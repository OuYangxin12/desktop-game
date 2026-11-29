/**
 * Match API tests for the local web desktop (design `r.local-web-play`,
 * `vr.e8-refresh`, `c.scope-mvp`):
 * - the initial view exposes only public data plus the human's own vision,
 * - illegal submissions are rejected without locking the position,
 * - repeated submissions with the same idempotency key never advance twice,
 * - five seeded matches run to a terminal state (no deadlock),
 * - pause/resume/abort and SSE snapshots work.
 */

// design: avalon#r.local-web-play
// design: avalon#vr.e8-refresh

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, it } from 'node:test'
import type { MatchView } from '../src/types.ts'
import { call, configureModels, createMatch, startTestApp, submitAction, type TestContext } from './harness.ts'

/** One human action that a generic driver can submit, if the phase needs one. */
function nextAction(view: MatchView): { action: Record<string, unknown>; speech?: string } | null {
  if (view.terminal !== undefined && view.terminal !== null) return null
  if (view.phase === 'TEAM_PROPOSAL') {
    if (view.leaderSeatId !== view.human.seatId) return null
    const team = view.seats.slice(0, view.requiredTeamSize).map((seat) => seat.seatId)
    return { action: { type: 'propose_team', team } }
  }
  if (view.phase === 'DISCUSSION') {
    const speech = '我先根据公开信息判断，建议本轮队伍先验证一下。'
    return { action: { type: 'speak', text: speech }, speech }
  }
  if (view.phase === 'TEAM_VOTE') return { action: { type: 'vote', vote: 'approve' } }
  if (view.phase === 'MISSION_EXECUTION') {
    if (!(view.proposal?.team.includes(view.human.seatId) ?? false)) return null
    return { action: { type: 'mission', card: view.human.canFailMission ? 'fail' : 'success' } }
  }
  if (view.phase === 'ASSASSINATION') {
    if (view.human.role === 'assassin' && view.human.assassinationTargets.length > 0) {
      return { action: { type: 'assassinate', targetSeat: view.human.assassinationTargets[0] } }
    }
    if (view.human.role === 'minion' && view.human.canAdvise) {
      const speech = '我看 1 号位最像梅林，建议刺客指认他。'
      return { action: { type: 'advise', text: speech }, speech }
    }
  }
  return null
}

/** Drive one match to its terminal state through the public HTTP API. */
async function driveGame(baseUrl: string, initial: MatchView): Promise<MatchView> {
  let view = initial
  for (let step = 0; step < 400; step++) {
    if (view.terminal !== undefined && view.terminal !== null) return view
    if (view.phase === 'PAUSED_TECH_ERROR') {
      const resumed = await call(baseUrl, `/api/matches/${view.matchId}/resume`, { method: 'POST', body: {} })
      assert.equal(resumed.status, 200)
      view = resumed.body.view
      continue
    }
    const next = nextAction(view)
    if (next === null) throw new Error(`no human action available in phase ${view.phase}`)
    const response = await submitAction(baseUrl, view.matchId, next.action, randomUUID(), next.speech)
    assert.equal(response.status, 200, `action failed in ${view.phase}: ${JSON.stringify(response.body)}`)
    view = response.body.view
  }
  throw new Error('match did not terminate within 400 steps')
}

describe('web match API', () => {
  const contexts: TestContext[] = []

  afterEach(async () => {
    for (const context of contexts.splice(0).reverse()) await context.close()
  })

  async function boot(): Promise<TestContext> {
    const context = await startTestApp()
    contexts.push(context)
    const configured = await configureModels(context.baseUrl)
    assert.equal(configured.status, 200, JSON.stringify(configured.body))
    return context
  }

  it('exposes only public data and the human private vision', async () => {
    const context = await boot()
    const view = await createMatch(context.baseUrl, { seed: 'seed-alpha', humanSeatId: 'seat-1' })

    assert.equal(view.seats.length, 5)
    assert.equal(view.human.seatId, 'seat-1')
    assert.ok(['merlin', 'loyal_servant', 'assassin', 'minion'].includes(view.human.role))
    assert.equal(view.phase, 'TEAM_PROPOSAL')
    assert.equal(view.leaderSeatId, 'seat-1')
    assert.equal(view.requiredTeamSize, 2)
    assert.equal(view.missionResults.length, 5)
    assert.equal(view.rejectStreak, 0)
    assert.deepEqual(view.missionResults, [null, null, null, null, null])

    const raw = JSON.stringify(view)
    assert.equal(raw.includes('privateThought'), false, 'views must never carry AI private thought')
    assert.equal(raw.includes('privateThought'), false)

    const health = await call(context.baseUrl, '/api/health')
    assert.equal(health.status, 200)
    assert.equal(health.body.controller, 'demo')
  })

  it('rejects illegal submissions without locking the human position', async () => {
    const context = await boot()
    const view = await createMatch(context.baseUrl, { seed: 'seed-invalid', humanSeatId: 'seat-1' })

    const wrongSize = await submitAction(context.baseUrl, view.matchId, { type: 'propose_team', team: ['seat-1'] }, randomUUID())
    assert.equal(wrongSize.status, 400)
    assert.equal(wrongSize.body.code, 'ERR_INVALID_ACTION')

    const duplicated = await submitAction(
      context.baseUrl,
      view.matchId,
      { type: 'propose_team', team: ['seat-1', 'seat-1'] },
      randomUUID(),
    )
    assert.equal(duplicated.status, 400)

    const stillWaiting = await call(context.baseUrl, `/api/matches/${view.matchId}`)
    assert.equal(stillWaiting.body.view.phase, 'TEAM_PROPOSAL', 'a rejected action must not advance the phase')

    const missingKey = await call(context.baseUrl, `/api/matches/${view.matchId}/action`, {
      method: 'POST',
      body: { action: { type: 'propose_team', team: ['seat-1', 'seat-2'] } },
    })
    assert.equal(missingKey.status, 400)
    assert.equal(missingKey.body.code, 'ERR_INVALID_SCHEMA')

    const ok = await submitAction(
      context.baseUrl,
      view.matchId,
      { type: 'propose_team', team: ['seat-1', 'seat-2'] },
      randomUUID(),
    )
    assert.equal(ok.status, 200)
    assert.notEqual(ok.body.view.phase, 'TEAM_PROPOSAL')
  })

  it('never advances twice for one idempotency key', async () => {
    const context = await boot()
    const view = await createMatch(context.baseUrl, { seed: 'seed-idem', humanSeatId: 'seat-1' })
    const key = `dup-${randomUUID()}`

    const first = await submitAction(context.baseUrl, view.matchId, { type: 'propose_team', team: ['seat-1', 'seat-3'] }, key)
    assert.equal(first.status, 200)
    assert.equal(first.body.duplicate, false)
    const feedLength = first.body.view.feed.length
    const updatedAt = first.body.view.updatedAt

    const second = await submitAction(context.baseUrl, view.matchId, { type: 'propose_team', team: ['seat-1', 'seat-3'] }, key)
    assert.equal(second.status, 200)
    assert.equal(second.body.duplicate, true)
    assert.equal(second.body.view.feed.length, feedLength, 'a duplicate must not append feed entries')
    assert.equal(second.body.view.updatedAt, updatedAt, 'a duplicate must not touch the match state')

    // Refresh (E8): reading the match returns the same authoritative state.
    const refreshed = await call(context.baseUrl, `/api/matches/${view.matchId}`)
    assert.equal(refreshed.status, 200)
    assert.equal(refreshed.body.view.feed.length, feedLength)
    assert.equal(refreshed.body.view.matchId, view.matchId)
  })

  it('runs five seeded matches to a terminal state without deadlock', async () => {
    const context = await boot()
    for (const seed of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
      const created = await createMatch(context.baseUrl, { seed })
      const terminal = await driveGame(context.baseUrl, created)
      assert.ok(terminal.terminal, `seed ${seed} must finish`)
      assert.ok(['blue', 'red'].includes(terminal.terminal.winner), `unexpected winner for ${seed}`)
      assert.equal(Object.keys(terminal.terminal.roles).length, 5)
      assert.equal(terminal.status, 'COMPLETED')
      assert.equal(JSON.stringify(terminal).includes('privateThought'), false)
    }
  })

  it('pauses with an actionable banner, resumes and aborts', async () => {
    const context = await boot()
    const view = await createMatch(context.baseUrl, { seed: 'seed-pause', humanSeatId: 'seat-1' })

    const paused = await call(context.baseUrl, `/api/matches/${view.matchId}/dev/pause`, { method: 'POST', body: {} })
    assert.equal(paused.status, 200)
    assert.equal(paused.body.view.phase, 'PAUSED_TECH_ERROR')
    assert.equal(paused.body.view.status, 'PAUSED_TECH_ERROR')
    assert.equal(paused.body.view.paused.resumesLeft, 3)

    const blocked = await submitAction(context.baseUrl, view.matchId, { type: 'speak', text: '你好' }, randomUUID())
    assert.equal(blocked.status, 409)
    assert.equal(blocked.body.code, 'ERR_MATCH_PAUSED')

    const resumed = await call(context.baseUrl, `/api/matches/${view.matchId}/resume`, { method: 'POST', body: {} })
    assert.equal(resumed.status, 200)
    assert.notEqual(resumed.body.view.phase, 'PAUSED_TECH_ERROR')

    const aborted = await call(context.baseUrl, `/api/matches/${view.matchId}/abort`, {
      method: 'POST',
      body: { reason: '测试结束' },
    })
    assert.equal(aborted.status, 200)
    assert.equal(aborted.body.view.terminal.outcome, 'aborted_technical')
    assert.equal(aborted.body.view.status, 'ABORTED_TECH_ERROR')

    const afterAbort = await submitAction(context.baseUrl, view.matchId, { type: 'vote', vote: 'approve' }, randomUUID())
    assert.equal(afterAbort.status, 409)
    assert.equal(afterAbort.body.code, 'ERR_MATCH_TERMINAL')
  })

  it('streams a snapshot and match updates over SSE', async () => {
    const context = await boot()
    const view = await createMatch(context.baseUrl, { seed: 'seed-sse', humanSeatId: 'seat-1' })
    const controller = new AbortController()
    const response = await fetch(`${context.baseUrl}/api/matches/${view.matchId}/events`, { signal: controller.signal })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)

    const reader = response.body?.getReader()
    assert.ok(reader)
    const first = await reader.read()
    const text = new TextDecoder().decode(first.value)
    assert.match(text, /event: snapshot/)
    assert.ok(text.includes(view.matchId))

    await reader.cancel()
    controller.abort()

    const unknown = await call(context.baseUrl, '/api/matches/not-a-match')
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.code, 'ERR_MATCH_NOT_FOUND')
  })
})
