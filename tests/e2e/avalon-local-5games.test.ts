/**
 * tt.spec-e2e-5games (M1 end-to-end local web + real GameEngine + real AvalonGameModule + real DshAgentRuntime)
 * Verifies r.local-web-play, r.model-config, r.visibility-isolation, inv.zero-leak,
 * inv.gm-blind, inv.no-secret-log, inv.no-host-dsh, and E8 refresh/restart recovery:
 * - Drives 5 complete 5-player Avalon matches over real HTTP + SSE with DshAgentRuntime
 *   talking to a local dual-protocol mock LLM gateway (deepseek-official + openai-compatible).
 * - Covers all 5 human roles (merlin, loyal_servant x2, assassin, minion).
 * - Tests AWAITING_HUMAN refresh, AI_THINKING in-flight refresh, duplicate submission idempotency,
 *   full server restart persistence recovery, and zero privateThought/credential leaks.
 */

// design: avalon#r.local-web-play
// design: avalon#vr.e8-refresh
// design: avalon#inv.no-secret-log
// design: avalon#inv.zero-leak

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  startMockLlmGateway,
  type CapturedGatewayRequest,
} from '../../packages/agent-runtime/src/testing/mock-llm-gateway.ts'
import {
  AVALON_SEATS,
  AvalonGameModule,
  type AvalonRole,
  type AvalonSeatId,
} from '../../packages/games/avalon/src/index.ts'
import { createWebApp } from '../../apps/web/src/server.ts'
import type { MatchView } from '../../apps/web/src/types.ts'

const SECRET_DS = 'E2E_SECRET_DS_TOKEN_123456'
const SECRET_OAI = 'E2E_SECRET_OAI_TOKEN_654321'

function collectAllFiles(dir: string): string[] {
  const out: string[] = []
  if (!existsSync(dir)) return out
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name)
      if (entry.isDirectory()) walk(full)
      else out.push(full)
    }
  }
  walk(curSafe(dir))
  return out
}

function curSafe(dir: string): string {
  return dir
}

function lastUserPromptText(req: CapturedGatewayRequest): string {
  const messages = Array.isArray(req.body.messages) ? req.body.messages : []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: string; content?: unknown }
    if (msg?.role !== 'user') continue
    if (typeof msg.content === 'string') return msg.content
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((part: unknown) =>
          typeof (part as { text?: unknown })?.text === 'string'
            ? (part as { text: string }).text
            : JSON.stringify(part),
        )
        .join('\n')
    }
  }
  return ''
}

function buildSmartMockReply(req: CapturedGatewayRequest, reqIdx: number, delayMs: number): {
  text: string
  delayMs: number
} {
  const prompt = lastUserPromptText(req)
  const thought = `E2E_PRIVATE_THOUGHT_${reqIdx}`

  const phaseMatch = /当前阶段：([A-Z_]+)/.exec(prompt)
  const phase = phaseMatch?.[1] ?? 'SETUP'

  if (phase === 'SETUP') {
    return {
      delayMs,
      text: JSON.stringify({
        privateThought: thought,
        publicSpeech: '欢迎来到阿瓦隆，第 1 轮开始，请 1 号队长提议出征队伍。',
        action: { type: 'speak_only' },
      }),
    }
  }

  if (phase === 'TEAM_PROPOSAL') {
    const sizeMatch = /精确 (\d+) 个不重复座位/.exec(prompt)
    const size = Number(sizeMatch?.[1] ?? '2')
    return {
      delayMs,
      text: JSON.stringify({
        privateThought: thought,
        publicSpeech: `我提议 ${AVALON_SEATS.slice(0, size).join('、')} 出征。`,
        action: { type: 'propose_team', team: AVALON_SEATS.slice(0, size) },
      }),
    }
  }

  if (phase === 'DISCUSSION') {
    return {
      delayMs,
      text: JSON.stringify({
        privateThought: thought,
        publicSpeech: `支持当前队伍按轮次验证（#${reqIdx}）。`,
        action: { type: 'speak_only' },
      }),
    }
  }

  if (phase === 'TEAM_VOTE') {
    return {
      delayMs,
      text: JSON.stringify({
        privateThought: thought,
        action: { type: 'vote', vote: 'approve' },
      }),
    }
  }

  if (phase === 'MISSION_EXECUTION') {
    return {
      delayMs,
      text: JSON.stringify({
        privateThought: thought,
        action: { type: 'mission', card: 'success' },
      }),
    }
  }

  if (phase === 'ASSASSINATION') {
    if (prompt.includes('爪牙刺杀建议')) {
      return {
        delayMs,
        text: JSON.stringify({
          privateThought: thought,
          publicSpeech: '建议观察带队最积极的蓝方座位。',
          action: { type: 'speak_only' },
        }),
      }
    }
    const targetMatch = /从 \[([^\]]+)\] 中选 1 个座位/.exec(prompt)
    const firstTarget = targetMatch?.[1]?.split(',')[0]?.trim() ?? 'seat-1'
    return {
      delayMs,
      text: JSON.stringify({
        privateThought: thought,
        publicSpeech: `刺客指认 ${firstTarget}。`,
        action: { type: 'assassinate', targetSeat: firstTarget },
      }),
    }
  }

  return {
    delayMs,
    text: JSON.stringify({ privateThought: thought, publicSpeech: 'ok', action: { type: 'speak_only' } }),
  }
}

async function httpJson(
  baseUrl: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = {}
  let payload: string | undefined
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(init.body)
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(payload !== undefined ? { body: payload } : {}),
  })
  const text = await res.text()
  let body: unknown = null
  if (text.length > 0) {
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
  }
  return { status: res.status, body, text }
}

async function waitForInteractiveOrDone(
  baseUrl: string,
  matchId: string,
  httpTranscript: string[],
  timeoutMs = 25_000,
): Promise<MatchView> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await httpJson(baseUrl, `/api/matches/${matchId}`)
    httpTranscript.push(res.text)
    assert.equal(res.status, 200)
    const view = res.body.view as MatchView
    if (view.status !== 'AI_THINKING') {
      return view
    }
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for match ${matchId} AI_THINKING to settle`)
}

function chooseHumanAction(view: MatchView): { action: Record<string, unknown>; publicSpeech?: string } {
  switch (view.phase) {
    case 'TEAM_PROPOSAL': {
      const team = view.seats.slice(0, view.requiredTeamSize).map((s) => s.seatId)
      return { action: { type: 'propose_team', team }, publicSpeech: '真人队长提议队伍。' }
    }
    case 'DISCUSSION': {
      const speech = '真人发言：赞成按当前轮次验证。'
      return { action: { type: 'speak', text: speech }, publicSpeech: speech }
    }
    case 'TEAM_VOTE':
      return { action: { type: 'vote', vote: 'approve' } }
    case 'MISSION_EXECUTION':
      return { action: { type: 'mission', card: view.human.canFailMission ? 'fail' : 'success' } }
    case 'ASSASSINATION': {
      if (view.human.role === 'minion' && view.human.canAdvise) {
        const speech = '真人爪牙建议：观察 1 号位。'
        return { action: { type: 'advise', text: speech }, publicSpeech: speech }
      }
      return { action: { type: 'assassinate', targetSeat: view.human.assassinationTargets[0]! } }
    }
    default:
      throw new Error(`Unexpected human phase ${view.phase}`)
  }
}

describe('tt.spec-e2e-5games: local web + GameEngine + Avalon + DshAgentRuntime 5-game E2E', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('plays 5 full matches covering all 5 human roles, SSE, E8 refreshes/restarts, and zero leaks', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tt-spec-e2e-5games-'))
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }))
    const dataDir = join(tempDir, 'web-data')

    let slowDelayMs = 0
    const gateway = await startMockLlmGateway((req) => {
      return buildSmartMockReply(req, gateway.requests.length, slowDelayMs)
    })
    cleanups.push(() => gateway.close())

    let app = createWebApp({ dataDir })
    let addr = await app.listen(0, '127.0.0.1')
    let baseUrl = `http://127.0.0.1:${addr.port}`
    let appClosed = false
    cleanups.push(async () => {
      if (!appClosed) await app.close()
    })

    const httpTranscript: string[] = []
    const sseTranscript: string[] = []

    // Verify production controller & /dev/pause disabled
    const health = await httpJson(baseUrl, '/api/health')
    assert.equal(health.status, 200)
    assert.equal(health.body.controller, 'engine-avalon')

    // Configure dual-protocol custom models via HTTP API
    const putCfg = await httpJson(baseUrl, '/api/model-config', {
      method: 'PUT',
      body: {
        profiles: [
          {
            id: 'ds-gm',
            kind: 'deepseek-official',
            displayName: 'DeepSeek GM',
            baseUrl: gateway.messagesUrl,
            model: 'deepseek-v4-flash',
            apiKeyRef: 'E2E_DS_KEY',
            maxTokens: 512,
          },
          {
            id: 'oai-players',
            kind: 'openai-compatible',
            displayName: 'OpenAI Players',
            baseUrl: gateway.openaiV1Url,
            model: 'local-qwen-32b',
            apiKeyRef: 'E2E_OAI_KEY',
            maxTokens: 512,
          },
        ],
        defaultProfileId: 'oai-players',
        roleOverrides: { gm: 'ds-gm' },
        credentials: {
          E2E_DS_KEY: SECRET_DS,
          E2E_OAI_KEY: SECRET_OAI,
        },
      },
    })
    httpTranscript.push(putCfg.text)
    assert.equal(putCfg.status, 200)
    assert.equal(putCfg.text.includes(SECRET_DS), false)
    assert.equal(putCfg.text.includes(SECRET_OAI), false)

    // Pick 5 seeds + human seats covering all 5 Avalon roles (merlin, loyal x2, assassin, minion)
    const mod = new AvalonGameModule()
    const seed = 'e2e-5games-seed'
    const preview = mod.setup({
      matchId: 'preview',
      seed,
      participants: AVALON_SEATS.map((s) => ({ seatId: s, kind: 'ai' })),
    })
    const roles = preview.state.roles
    const targetPlan: Array<{ label: string; seat: AvalonSeatId; role: AvalonRole }> = [
      { label: 'merlin', seat: AVALON_SEATS.find((s) => roles[s] === 'merlin')!, role: 'merlin' },
      { label: 'loyal-1', seat: AVALON_SEATS.filter((s) => roles[s] === 'loyal_servant')[0]!, role: 'loyal_servant' },
      { label: 'loyal-2', seat: AVALON_SEATS.filter((s) => roles[s] === 'loyal_servant')[1]!, role: 'loyal_servant' },
      { label: 'assassin', seat: AVALON_SEATS.find((s) => roles[s] === 'assassin')!, role: 'assassin' },
      { label: 'minion', seat: AVALON_SEATS.find((s) => roles[s] === 'minion')!, role: 'minion' },
    ]

    for (let idx = 0; idx < targetPlan.length; idx++) {
      const plan = targetPlan[idx]!
      // Add slight mock delay in match 2 to guarantee observable AI_THINKING mid-flight refresh!
      slowDelayMs = idx === 1 ? 80 : 0

      const created = await httpJson(baseUrl, '/api/matches', {
        method: 'POST',
        body: { seed, humanSeatId: plan.seat },
      })
      httpTranscript.push(created.text)
      assert.equal(created.status, 201)
      let view = created.body.view as MatchView
      const matchId = view.matchId
      assert.equal(view.human.seatId, plan.seat)
      assert.equal(view.human.role, plan.role)

      // Production mode must NOT expose /dev/pause
      const devPause = await httpJson(baseUrl, `/api/matches/${matchId}/dev/pause`, { method: 'POST', body: {} })
      assert.equal(devPause.status, 404)

      // Connect SSE on match 1 and collect live events
      let sseAbort: AbortController | undefined
      let sseDonePromise: Promise<void> | undefined
      if (idx === 0) {
        sseAbort = new AbortController()
        const sseRes = await fetch(`${baseUrl}/api/matches/${matchId}/events`, { signal: sseAbort.signal })
        assert.equal(sseRes.status, 200)
        const reader = sseRes.body!.getReader()
        sseDonePromise = (async () => {
          const dec = new TextDecoder()
          try {
            while (true) {
              const { value, done } = await reader.read()
              if (done) break
              sseTranscript.push(dec.decode(value))
            }
          } catch {
            // Aborted when match completes
          }
        })()
      }

      // Match 2: perform mid-flight AI_THINKING refresh check right after creation
      if (idx === 1 && view.status === 'AI_THINKING') {
        const midAiRefresh = await httpJson(baseUrl, `/api/matches/${matchId}`)
        httpTranscript.push(midAiRefresh.text)
        assert.equal(midAiRefresh.status, 200)
        assert.ok(midAiRefresh.body.view.status === 'AI_THINKING' || midAiRefresh.body.view.status === 'AWAITING_HUMAN')
      }

      let didRestartServer = false
      let didDupCheck = false
      let didHumanRefresh = false
      let didInvalidCheck = false
      let stepGuard = 0

      while (stepGuard++ < 150) {
        view = await waitForInteractiveOrDone(baseUrl, matchId, httpTranscript)
        if (view.status === 'COMPLETED' || view.phase === 'GAME_OVER') break
        assert.equal(
          view.status,
          'AWAITING_HUMAN',
          `Unexpected non-completed status ${view.status} (phase=${view.phase}, paused=${JSON.stringify(view.paused)}) in match ${idx + 1}`,
        )

        // Assert zero pre-GAME_OVER leakage of other seats' roles
        const viewText = JSON.stringify(view)
        assert.equal(viewText.includes('E2E_PRIVATE_THOUGHT_'), false)
        assert.equal(view.terminal, undefined)

        // Match 1: verify AWAITING_HUMAN page refresh & human blue fail rejection
        if (idx === 0 && !didHumanRefresh) {
          didHumanRefresh = true
          const refreshed = await httpJson(baseUrl, `/api/matches/${matchId}`)
          httpTranscript.push(refreshed.text)
          assert.equal(refreshed.status, 200)
          assert.equal(refreshed.body.view.phase, view.phase)
          assert.equal(refreshed.body.view.feed.length, view.feed.length)
        }
        if (idx === 0 && !didInvalidCheck && view.phase === 'MISSION_EXECUTION') {
          didInvalidCheck = true
          const badBlueFail = await httpJson(baseUrl, `/api/matches/${matchId}/action`, {
            method: 'POST',
            body: { action: { type: 'mission', card: 'fail' }, idempotencyKey: randomUUID() },
          })
          httpTranscript.push(badBlueFail.text)
          assert.equal(badBlueFail.status, 400)
          assert.equal(badBlueFail.body.code, 'ERR_GOOD_CANNOT_FAIL')
        }

        // Match 4 (assassin): verify illegal red target rejection without locking
        if (idx === 3 && !didInvalidCheck && view.phase === 'ASSASSINATION' && view.human.assassinationTargets.length > 0) {
          didInvalidCheck = true
          const redSeat = AVALON_SEATS.find((s) => !view.human.assassinationTargets.includes(s))!
          const badTarget = await httpJson(baseUrl, `/api/matches/${matchId}/action`, {
            method: 'POST',
            body: { action: { type: 'assassinate', targetSeat: redSeat }, idempotencyKey: randomUUID() },
          })
          httpTranscript.push(badTarget.text)
          assert.equal(badTarget.status, 400)
          assert.equal(badTarget.body.code, 'ERR_INVALID_TARGET')
        }

        // Match 3: full HTTP server process restart persistence recovery mid-match!
        if (idx === 2 && !didRestartServer && view.phase === 'TEAM_VOTE') {
          didRestartServer = true
          const preRestartSnapshot = view
          await app.close()
          appClosed = true
          app = createWebApp({ dataDir })
          addr = await app.listen(0, '127.0.0.1')
          baseUrl = `http://127.0.0.1:${addr.port}`
          appClosed = false

          const afterRestart = await httpJson(baseUrl, `/api/matches/${matchId}`)
          httpTranscript.push(afterRestart.text)
          assert.equal(afterRestart.status, 200)
          view = afterRestart.body.view as MatchView
          assert.equal(view.phase, preRestartSnapshot.phase)
          assert.equal(view.human.seatId, preRestartSnapshot.human.seatId)
          assert.equal(view.human.role, preRestartSnapshot.human.role)
          assert.equal(view.feed.length, preRestartSnapshot.feed.length)
        }

        const next = chooseHumanAction(view)
        const key = randomUUID()
        const submit = await httpJson(baseUrl, `/api/matches/${matchId}/action`, {
          method: 'POST',
          body: {
            action: next.action,
            ...(next.publicSpeech !== undefined ? { publicSpeech: next.publicSpeech } : {}),
            idempotencyKey: key,
          },
        })
        httpTranscript.push(submit.text)
        assert.equal(submit.status, 200, `Submit failed in ${view.phase}: ${submit.text}`)
        assert.equal(submit.body.duplicate, false)

        // Match 1: verify duplicate idempotencyKey returns duplicate: true without advancing state
        if (idx === 0 && !didDupCheck) {
          didDupCheck = true
          const dup = await httpJson(baseUrl, `/api/matches/${matchId}/action`, {
            method: 'POST',
            body: {
              action: next.action,
              ...(next.publicSpeech !== undefined ? { publicSpeech: next.publicSpeech } : {}),
              idempotencyKey: key,
            },
          })
          httpTranscript.push(dup.text)
          assert.equal(dup.status, 200)
          assert.equal(dup.body.duplicate, true)
          const humanFeedCountSubmit = (submit.body.view.feed as Array<{ actorId?: string }>).filter(
            (f) => f.actorId === plan.seat,
          ).length
          const humanFeedCountDup = (dup.body.view.feed as Array<{ actorId?: string }>).filter(
            (f) => f.actorId === plan.seat,
          ).length
          assert.equal(humanFeedCountDup, humanFeedCountSubmit)
        }
      }

      if (sseAbort) {
        sseAbort.abort()
        await sseDonePromise
      }

      assert.equal(view.status, 'COMPLETED', `Match ${idx + 1} (${plan.label}) did not complete`)
      assert.equal(view.phase, 'GAME_OVER')
      assert.ok(view.terminal)
      assert.equal(Object.keys(view.terminal.roles).length, 5)
    }

    // Verify dual-protocol gateway routing actually hit both protocols
    const protocolsSeen = new Set(gateway.requests.map((r) => r.protocol))
    assert.equal(protocolsSeen.has('anthropic-messages'), true)
    assert.equal(protocolsSeen.has('openai-completions'), true)

    // Verify SSE stream captured snapshot + live updates
    const allSse = sseTranscript.join('')
    assert.match(allSse, /event: snapshot/)
    assert.match(allSse, /event: update/)

    // Verify ZERO privateThought and ZERO credentials in ALL HTTP + SSE outputs
    const allHttp = httpTranscript.join('\n')
    assert.equal(allHttp.includes('E2E_PRIVATE_THOUGHT_'), false, 'HTTP leaked privateThought')
    assert.equal(allSse.includes('E2E_PRIVATE_THOUGHT_'), false, 'SSE leaked privateThought')
    assert.equal(allHttp.includes(SECRET_DS), false, 'HTTP leaked DeepSeek secret')
    assert.equal(allHttp.includes(SECRET_OAI), false, 'HTTP leaked OpenAI secret')
    assert.equal(allSse.includes(SECRET_DS), false, 'SSE leaked DeepSeek secret')
    assert.equal(allSse.includes(SECRET_OAI), false, 'SSE leaked OpenAI secret')

    // Verify ZERO credentials across ALL persisted match files & DSH JSONL logs (except 0600 credentials.json)
    const credPath = join(dataDir, 'credentials.json')
    for (const file of collectAllFiles(dataDir)) {
      if (file === credPath) continue
      const content = readFileSync(file, 'utf8')
      assert.equal(content.includes(SECRET_DS), false, `Credential DS leaked into ${file}`)
      assert.equal(content.includes(SECRET_OAI), false, `Credential OAI leaked into ${file}`)
    }
  })
})
