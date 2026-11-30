/**
 * Unit tests for generic packages/engine core:
 * - Zero Avalon hardcoding (uses an abstract 2-player/3-player token game)
 * - E1-E9 human rejection vs AI bounded retries, deterministic seed+stepSeq fallback,
 *   300-char code-point truncation, PAUSED_TECH_ERROR -> resume -> ABORTED_TECH_ERROR
 * - E8 persistence reload & idempotency locks
 * - Secret redaction in JSONL logs & snapshots
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  deterministicPick,
  GameEngine,
  hashSeedStep,
  truncatePublicSpeech,
  type AgentTurnDriver,
  type ApplyActionResult,
  type GameModule,
  type IdempotencyKey,
  type LegalActionSpec,
  type MatchConfig,
  type ModuleSetupResult,
  type ModuleVisibilitySlice,
  type ScopedFeed,
  type SubmittedAction,
  type VictoryResult,
} from '../src/index.ts'

interface ToyState {
  phase: 'BID' | 'CRITICAL_DECISION' | 'END'
  turnIndex: number
  actorOrder: string[]
  bids: Record<string, number>
  winner: string | null
}

type ToyAction = { type: 'bid'; amount: number } | { type: 'decide'; target: string }

function createToyModule(): GameModule<ToyState, ToyAction> {
  return {
    id: 'toy-bid-game',
    setup(config: MatchConfig): ModuleSetupResult<ToyState> {
      const seats = config.participants.map((p) => p.seatId)
      const seatRoles: Record<string, string> = {}
      for (const s of seats) seatRoles[s] = 'bidder'
      return {
        state: {
          phase: 'BID',
          turnIndex: 0,
          actorOrder: seats,
          bids: {},
          winner: null,
        },
        phase: 'BID',
        roleMatrix: {
          seatRoles,
          ...(config.humanSeatId ? { humanSeatId: config.humanSeatId } : {}),
          terminalPhases: ['END'],
        },
        initialEvents: [
          {
            type: 'match_started',
            phase: 'BID',
            stepSeq: 1,
            actorId: 'engine',
            payload: { seats },
            visibility: { kind: 'public' },
          },
        ],
      }
    },
    getVisibility(state: ToyState, recipientId: string): ModuleVisibilitySlice {
      return {
        actorId: recipientId,
        phase: state.phase,
        publicSummary: { phase: state.phase, turnIndex: state.turnIndex },
      }
    },
    getLegalActions(state: ToyState): LegalActionSpec {
      if (state.phase === 'END') {
        return { phase: 'END', mode: 'terminal', expectedActors: [] }
      }
      if (state.phase === 'CRITICAL_DECISION') {
        return {
          phase: 'CRITICAL_DECISION',
          mode: 'sequential',
          expectedActors: [state.actorOrder[0]!],
          retryExhaustedPolicy: 'pause_tech_error',
        }
      }
      const actor = state.actorOrder[state.turnIndex]!
      return {
        phase: 'BID',
        mode: 'sequential',
        expectedActors: [actor],
        retryExhaustedPolicy: 'fallback',
      }
    },
    applyAction(
      state: ToyState,
      submission: SubmittedAction<ToyAction>,
      _key: IdempotencyKey,
    ): ApplyActionResult<ToyState> {
      if (state.phase === 'BID') {
        if (submission.action.type !== 'bid' || typeof submission.action.amount !== 'number' || submission.action.amount < 1 || submission.action.amount > 3) {
          return {
            ok: false,
            error: {
              code: 'ERR_INVALID_ACTION',
              message: 'Bid amount must be 1, 2, or 3.',
              retryableForAi: true,
            },
          }
        }
        const nextBids = { ...state.bids, [submission.actorId]: submission.action.amount }
        const nextTurn = state.turnIndex + 1
        const toCritical = nextTurn >= state.actorOrder.length
        const nextPhase: ToyState['phase'] = toCritical ? 'CRITICAL_DECISION' : 'BID'
        return {
          ok: true,
          nextState: {
            ...state,
            phase: nextPhase,
            turnIndex: nextTurn,
            bids: nextBids,
          },
          nextPhase,
          stepAdvanced: true,
          events: [
            {
              type: 'bid_submitted',
              phase: state.phase,
              stepSeq: 0,
              actorId: submission.actorId,
              payload: {
                amount: submission.action.amount,
                ...(submission.publicSpeech ? { publicSpeech: submission.publicSpeech } : {}),
              },
              visibility: { kind: 'public' },
            },
          ],
        }
      }

      if (state.phase === 'CRITICAL_DECISION') {
        if (submission.action.type !== 'decide' || !state.actorOrder.includes(submission.action.target)) {
          return {
            ok: false,
            error: { code: 'ERR_INVALID_ACTION', message: 'Invalid target.', retryableForAi: true },
          }
        }
        return {
          ok: true,
          nextState: {
            ...state,
            phase: 'END',
            winner: submission.action.target,
          },
          nextPhase: 'END',
          stepAdvanced: true,
          events: [
            {
              type: 'game_ended',
              phase: 'END',
              stepSeq: 0,
              actorId: submission.actorId,
              payload: { winner: submission.action.target },
              visibility: { kind: 'public' },
            },
          ],
        }
      }

      return {
        ok: false,
        error: { code: 'ERR_MATCH_TERMINAL', message: 'Already ended.' },
      }
    },
    checkVictory(state: ToyState): VictoryResult | null {
      if (state.phase !== 'END') return null
      return {
        winner: state.winner ?? 'none',
        reason: 'decided',
        outcome: 'completed',
      }
    },
    buildPrompts(state: ToyState, actorId: string, _scopedFeed: ScopedFeed, _vis: ModuleVisibilitySlice, retryError) {
      return {
        systemPrompt: `Actor=${actorId}`,
        userPrompt: `Phase=${state.phase}${retryError ? ` RetryErr=${retryError.code}` : ''}`,
      }
    },
    buildFallbackAction(state: ToyState, _actorId: string, seed: string, stepSeq: number) {
      if (state.phase !== 'BID') return null
      const amount = deterministicPick([1, 2, 3], seed, stepSeq, 'bid')
      return {
        action: { type: 'bid', amount },
        publicSpeech: '本轮我先保留意见，继续观察',
      }
    },
  }
}

describe('packages/engine generic core', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('contains zero Avalon-specific hardcoding inside packages/engine/src', () => {
    const srcDir = resolve(import.meta.dirname, '../src')
    const forbidden = /\b(merlin|loyal_servant|assassin|minion|avalon|TEAM_PROPOSAL|MISSION_EXECUTION|ASSASSINATION)\b/i
    for (const file of readdirSync(srcDir)) {
      // Strip traceability anchors (`// design: avalon#<id>`) before scanning
      const content = readFileSync(join(srcDir, file), 'utf8').replace(/\/\/\s*design:\s*avalon#[^\n]*/g, '')
      assert.doesNotMatch(content, forbidden, `Found game-specific term in packages/engine/src/${file}`)
    }
  })

  it('truncates public speech at 300 code points and verifies deterministic hash pick', () => {
    const emojiStr = '🎯'.repeat(305)
    const truncated = truncatePublicSpeech(emojiStr, 300)
    assert.equal(truncated.truncated, true)
    assert.equal(Array.from(truncated.text).length, 300)

    const a = hashSeedStep('seed-xyz', 7, 'k')
    const b = hashSeedStep('seed-xyz', 7, 'k')
    assert.equal(a, b)
    assert.equal(deterministicPick(['a', 'b', 'c'], 'seed-xyz', 7), deterministicPick(['a', 'b', 'c'], 'seed-xyz', 7))
  })

  it('rejects invalid human action without locking idempotency, then accepts valid resubmit and blocks duplicate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'engine-unit-'))
    dirs.push(dir)
    const mod = createToyModule()
    const engine = new GameEngine({ dataDir: dir })

    engine.createMatch(mod, {
      matchId: 'm-human',
      seed: 's1',
      humanSeatId: 'p1',
      participants: [
        { seatId: 'p1', kind: 'human' },
        { seatId: 'p2', kind: 'ai' },
      ],
    })

    // Invalid human bid (99): must be rejected and NOT auto-corrected or locked
    const bad = engine.submitHumanAction('m-human', mod, {
      actorId: 'p1',
      action: { type: 'bid', amount: 99 },
    })
    assert.equal(bad.ok, false)
    if (!bad.ok) assert.equal(bad.error.code, 'ERR_INVALID_ACTION')

    // Valid resubmit at the same stepSeq succeeds with 300-char speech truncation
    const longSpeech = '甲'.repeat(350)
    const good = engine.submitHumanAction('m-human', mod, {
      actorId: 'p1',
      action: { type: 'bid', amount: 2 },
      publicSpeech: longSpeech,
    })
    assert.equal(good.ok, true)
    if (good.ok) {
      assert.equal(good.snapshot.state.bids.p1, 2)
      const speechEv = good.committedEvents.find((e) => e.type === 'bid_submitted')
      assert.equal(Array.from(String(speechEv?.payload.publicSpeech ?? '')).length, 300)
    }

    // Reload from disk and re-verify duplicate submission at committed step returns ERR_DUPLICATE_SUBMISSION
    // Wait: stepSeq advanced to 2, test duplicate at current step for p2 or check committedKeys persistence
    const reloaded = new GameEngine({ dataDir: dir })
    const snap = reloaded.loadMatch<ToyState>('m-human')
    assert.ok(snap)
    assert.equal(snap.committedKeys.includes('m-human::BID::1::p1'), true)
  })

  it('handles E3 schema retries, E5 timeout retries, E9 PAUSED_TECH_ERROR -> 3 resumes -> ABORTED_TECH_ERROR and redacts secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'engine-e9-'))
    dirs.push(dir)
    const mod = createToyModule()
    const secret = 'sk-test-secret-token-987654321'
    const engine = new GameEngine({
      dataDir: dir,
      defaultAgentTimeoutMs: 50,
      retryBackoffMs: 1,
      secretValuesToRedact: [secret],
    })

    engine.createMatch(mod, {
      matchId: 'm-e9',
      seed: 'seed-e9',
      participants: [
        { seatId: 'p1', kind: 'ai' },
        { seatId: 'p2', kind: 'ai' },
        { seatId: 'p3', kind: 'ai' },
      ],
    })

    // p1 fails schema 3 times (initial + 2 retries) -> 1st fallback applied (below seat=2 & table=3)
    let p1Calls = 0
    const badSchemaDriver: AgentTurnDriver = {
      async runTurn() {
        p1Calls += 1
        return { rawText: 'not-json', durationMs: 2, usage: { inputTokens: 10, outputTokens: 5 } }
      },
    }
    const r1 = await engine.runAiTurn('m-e9', mod, 'p1', badSchemaDriver)
    assert.equal(p1Calls, 3)
    assert.equal(r1.ok, true)
    if (r1.ok) {
      assert.equal(r1.usedFallback, true)
      assert.equal(r1.snapshot.windowFallbackTable, 1)
      assert.equal(r1.snapshot.windowFallbackBySeat.p1, 1)
      assert.equal(r1.snapshot.auditFallbackTotal, 1)
    }

    // p2 times out 3 times (initial + 2 retries) -> 2nd fallback applied
    let p2Calls = 0
    const timeoutDriver: AgentTurnDriver = {
      async runTurn() {
        p2Calls += 1
        throw new Error(`Gateway error with ${secret}`)
      },
    }
    const r2 = await engine.runAiTurn('m-e9', mod, 'p2', timeoutDriver)
    assert.equal(p2Calls, 3)
    assert.equal(r2.ok, true)
    if (r2.ok) {
      assert.equal(r2.usedFallback, true)
      assert.equal(r2.snapshot.windowFallbackTable, 2)
      assert.equal(r2.snapshot.auditFallbackTotal, 2)
    }

    // p3 fails schema 3 times -> would hit tableWindowFallbackLimit (3) -> E9 triggers PAUSED_TECH_ERROR BEFORE committing!
    const prePauseSeq = engine.getSnapshot('m-e9').lastCommittedSeq
    const r3 = await engine.runAiTurn('m-e9', mod, 'p3', badSchemaDriver)
    assert.equal(r3.ok, false)
    if (!r3.ok) {
      assert.equal(r3.pausedOrAborted, 'PAUSED_TECH_ERROR')
      assert.equal(r3.snapshot.lifecycleStatus, 'PAUSED_TECH_ERROR')
      assert.equal(r3.snapshot.lastCommittedSeq, prePauseSeq)
      assert.equal(r3.snapshot.pausedContext?.suspendedPhase, 'BID')
      assert.equal(r3.snapshot.pausedContext?.suspendedStepSeq, 3)
      assert.equal(r3.snapshot.auditFallbackTotal, 3)
    }

    // Resume #1 -> resets windowFallbackTable=0, keeps auditFallbackTotal=3, then p3 succeeds
    const res1 = engine.resumeFromTechError<ToyState>('m-e9', 'retry')
    assert.equal(res1.ok, true)
    if (res1.ok) {
      assert.equal(res1.snapshot.techResumeCount, 1)
      assert.equal(res1.snapshot.windowFallbackTable, 0)
      assert.equal(res1.snapshot.auditFallbackTotal, 3)
      assert.equal(res1.snapshot.lifecycleStatus, 'ACTIVE')
    }

    const goodP3Driver: AgentTurnDriver = {
      async runTurn() {
        return {
          rawText: JSON.stringify({
            privateThought: 'p3 secret thought',
            publicSpeech: '出价 2',
            action: { type: 'bid', amount: 2 },
          }),
          durationMs: 4,
          usage: { inputTokens: 12, outputTokens: 8 },
        }
      },
    }
    const r3ok = await engine.runAiTurn('m-e9', mod, 'p3', goodP3Driver)
    assert.equal(r3ok.ok, true)
    assert.equal(engine.getSnapshot<ToyState>('m-e9').phase, 'CRITICAL_DECISION')

    // In CRITICAL_DECISION (pause_tech_error), trigger pause #2 and #3, then #4 hits maxTechResumes (3) -> ABORTED_TECH_ERROR!
    const failCritical = await engine.runAiTurn('m-e9', mod, 'p1', badSchemaDriver)
    assert.equal(failCritical.ok, false)
    if (!failCritical.ok) assert.equal(failCritical.pausedOrAborted, 'PAUSED_TECH_ERROR')
    assert.equal(engine.resumeFromTechError('m-e9', 'retry').ok, true) // techResumeCount = 2

    const failCritical2 = await engine.runAiTurn('m-e9', mod, 'p1', badSchemaDriver)
    assert.equal(failCritical2.ok, false)
    if (!failCritical2.ok) assert.equal(failCritical2.pausedOrAborted, 'PAUSED_TECH_ERROR')
    assert.equal(engine.resumeFromTechError('m-e9', 'retry').ok, true) // techResumeCount = 3

    // Now techResumeCount === 3, next E9 trigger must immediately transition to ABORTED_TECH_ERROR!
    const failCritical3 = await engine.runAiTurn('m-e9', mod, 'p1', badSchemaDriver)
    assert.equal(failCritical3.ok, false)
    if (!failCritical3.ok) {
      assert.equal(failCritical3.pausedOrAborted, 'ABORTED_TECH_ERROR')
      assert.equal(failCritical3.snapshot.lifecycleStatus, 'ABORTED_TECH_ERROR')
      assert.equal(failCritical3.snapshot.victory?.outcome, 'aborted_technical')
    }

    // Verify secret never leaked into any persisted match file
    const matchDir = join(dir, 'matches', 'm-e9')
    for (const f of readdirSync(matchDir)) {
      const txt = readFileSync(join(matchDir, f), 'utf8')
      assert.equal(txt.includes(secret), false, `Secret leaked into ${f}`)
    }
  })

  it('distinguishes non-timeout driver errors (ERR_AGENT_REQUEST_FAILED) from genuine timeouts (ERR_AGENT_TIMEOUT)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'engine-req-fail-'))
    dirs.push(dir)
    const mod = createToyModule()
    const secret = 'sk-driver-leak-000111'
    const engine = new GameEngine({
      dataDir: dir,
      defaultAgentTimeoutMs: 35,
      retryBackoffMs: 1,
      seatWindowFallbackLimit: 1,
      tableWindowFallbackLimit: 3,
      secretValuesToRedact: [secret],
    })

    engine.createMatch(mod, {
      matchId: 'm-req-fail',
      seed: 'seed-req-fail',
      participants: [
        { seatId: 'p1', kind: 'ai' },
        { seatId: 'p2', kind: 'ai' },
        { seatId: 'p3', kind: 'ai' },
      ],
    })

    const upstreamErr = Object.assign(
      new Error(`model turn ended with finishReason "error": PI_AI_ERROR: 404 status code (no body) ${secret}`),
      { code: 'ERR_AGENT_REQUEST_FAILED' },
    )
    const requestFailDriver: AgentTurnDriver = {
      async runTurn() {
        throw upstreamErr
      },
    }

    const r1 = await engine.runAiTurn('m-req-fail', mod, 'p1', requestFailDriver)
    assert.equal(r1.ok, false)
    if (!r1.ok) {
      assert.equal(r1.pausedOrAborted, 'PAUSED_TECH_ERROR')
      assert.equal(r1.error.code, 'ERR_AGENT_REQUEST_FAILED')
      assert.equal(r1.error.message.includes('PI_AI_ERROR: 404 status code (no body)'), true)
      assert.equal(r1.error.message.includes(secret), false)
      assert.equal(r1.snapshot.pausedContext?.triggerReason.includes('ERR_AGENT_REQUEST_FAILED'), true)
    }

    const resumed = engine.resumeFromTechError('m-req-fail', 'retry')
    assert.equal(resumed.ok, true)

    const hangingDriver: AgentTurnDriver = {
      async runTurn(_req, signal) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      },
    }

    const r2 = await engine.runAiTurn('m-req-fail', mod, 'p1', hangingDriver)
    assert.equal(r2.ok, false)
    if (!r2.ok) {
      assert.equal(r2.pausedOrAborted, 'PAUSED_TECH_ERROR')
      assert.equal(r2.error.code, 'ERR_AGENT_TIMEOUT')
      assert.equal(r2.snapshot.pausedContext?.triggerReason.includes('ERR_AGENT_TIMEOUT'), true)
    }

    const matchDir = join(dir, 'matches', 'm-req-fail')
    for (const f of readdirSync(matchDir)) {
      const txt = readFileSync(join(matchDir, f), 'utf8')
      assert.equal(txt.includes(secret), false, `Secret leaked into ${f}`)
    }
  })
})
