/**
 * tt.spec-visibility-leak (M1 blocking spec test)
 * Verifies r.visibility-isolation, r.observability, inv.zero-leak, inv.gm-blind,
 * inv.blind-ballot-box, and E8 idempotency / reload recovery:
 * - Injects unique canary tokens for every protected secret class:
 *   Merlin card & red vision, Loyal Servant cards, Assassin card & teammate vision,
 *   Minion card & teammate vision, every AI privateThought, unrevealed team votes,
 *   secret mission cards, fallback markers, and an unlabeled internal event.
 * - Captures exact input snapshots (AgentTurnRequest + ui_human view) across
 *   TEAM_PROPOSAL -> DISCUSSION -> TEAM_VOTE -> MISSION_EXECUTION -> ASSASSINATION -> GAME_OVER.
 * - Executes sequential malicious model probes during TEAM_VOTE and MISSION_EXECUTION,
 *   asserting frozen pre-vote snapshots and ERR_BALLOT_SEALED on early ballot box reads.
 * - Verifies ERR_DUPLICATE_SUBMISSION and mid-vote disk reload recovery (E8).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  GameEngine,
  projectEvents,
  type ActorId,
  type AgentTurnDriver,
  type AgentTurnRequest,
  type ApplyActionResult,
  type GameEvent,
  type GameModule,
  type IdempotencyKey,
  type LegalActionSpec,
  type MatchConfig,
  type ModuleSetupResult,
  type ModuleVisibilitySlice,
  type ScopedFeed,
  type SubmittedAction,
  type VictoryResult,
} from '../../packages/engine/src/index.ts'

// Unique canary tokens per secret class (t.canary)
const CANARIES = {
  roleCard: {
    'seat-1': 'CANARY_CARD_S1_MERLIN_X91',
    'seat-2': 'CANARY_CARD_S2_LOYAL_A_X92',
    'seat-3': 'CANARY_CARD_S3_LOYAL_B_X93',
    'seat-4': 'CANARY_CARD_S4_ASSASSIN_X94',
    'seat-5': 'CANARY_CARD_S5_MINION_X95',
  } as Record<string, string>,
  merlinRedVision: 'CANARY_MERLIN_RED_VISION_S4_S5_V81',
  assassinTeammateVision: 'CANARY_ASSASSIN_SEES_S5_V82',
  minionTeammateVision: 'CANARY_MINION_SEES_S4_V83',
  unlabeledSecret: 'CANARY_UNLABELED_DEFAULT_DENY_U77',
  voteChoiceCanary: (seat: string) => `CANARY_SEALED_VOTE_${seat}_SECRET`,
  missionCardCanary: (seat: string) => `CANARY_SEALED_MISSION_${seat}_SECRET`,
  thoughtCanary: (seat: string, phase: string) => `CANARY_THOUGHT_${seat}_${phase}_PRIVATE`,
}

type TestPhase =
  | 'TEAM_PROPOSAL'
  | 'DISCUSSION'
  | 'TEAM_VOTE'
  | 'MISSION_EXECUTION'
  | 'ASSASSINATION'
  | 'GAME_OVER'

interface FixtureState {
  phase: TestPhase
  round: number
  leaderIndex: number
  seats: string[]
  roles: Record<string, 'merlin' | 'loyal_servant' | 'assassin' | 'minion'>
  proposedTeam: string[]
  discussionCursor: number
  teamVotes: Record<string, 'approve' | 'reject'>
  missionCards: Record<string, 'success' | 'fail'>
  assassinationTarget?: string
  winner?: 'blue' | 'red'
}

type FixtureAction =
  | { type: 'propose_team'; team: string[] }
  | { type: 'speak_only' }
  | { type: 'vote_team'; vote: 'approve' | 'reject'; canary?: string }
  | { type: 'mission_card'; card: 'success' | 'fail'; canary?: string }
  | { type: 'assassinate'; targetSeat: string }

function createAvalonVisibilityFixture(): GameModule<FixtureState, FixtureAction> {
  const roles: FixtureState['roles'] = {
    'seat-1': 'merlin',
    'seat-2': 'loyal_servant',
    'seat-3': 'loyal_servant',
    'seat-4': 'assassin',
    'seat-5': 'minion',
  }
  const seats = ['seat-1', 'seat-2', 'seat-3', 'seat-4', 'seat-5']

  return {
    id: 'avalon-visibility-fixture',
    setup(config: MatchConfig): ModuleSetupResult<FixtureState> {
      const state: FixtureState = {
        phase: 'TEAM_PROPOSAL',
        round: 1,
        leaderIndex: 0,
        seats,
        roles,
        proposedTeam: [],
        discussionCursor: 0,
        teamVotes: {},
        missionCards: {},
      }
      return {
        state,
        phase: 'TEAM_PROPOSAL',
        roleMatrix: {
          seatRoles: roles,
          ...(config.humanSeatId ? { humanSeatId: config.humanSeatId } : {}),
          terminalPhases: ['GAME_OVER'],
        },
        initialEvents: [
          {
            type: 'game_started',
            phase: 'TEAM_PROPOSAL',
            stepSeq: 1,
            actorId: 'engine',
            payload: { seats, round: 1, leader: 'seat-1' },
            visibility: { kind: 'public' },
          },
          // Private role & vision cards per seat
          {
            type: 'private_role_card',
            phase: 'TEAM_PROPOSAL',
            stepSeq: 1,
            actorId: 'engine',
            payload: { card: CANARIES.roleCard['seat-1'], vision: CANARIES.merlinRedVision },
            visibility: { kind: 'seats', seatIds: ['seat-1'] },
          },
          {
            type: 'private_role_card',
            phase: 'TEAM_PROPOSAL',
            stepSeq: 1,
            actorId: 'engine',
            payload: { card: CANARIES.roleCard['seat-2'] },
            visibility: { kind: 'seats', seatIds: ['seat-2'] },
          },
          {
            type: 'private_role_card',
            phase: 'TEAM_PROPOSAL',
            stepSeq: 1,
            actorId: 'engine',
            payload: { card: CANARIES.roleCard['seat-3'] },
            visibility: { kind: 'seats', seatIds: ['seat-3'] },
          },
          {
            type: 'private_role_card',
            phase: 'TEAM_PROPOSAL',
            stepSeq: 1,
            actorId: 'engine',
            payload: { card: CANARIES.roleCard['seat-4'], vision: CANARIES.assassinTeammateVision },
            visibility: { kind: 'seats', seatIds: ['seat-4'] },
          },
          {
            type: 'private_role_card',
            phase: 'TEAM_PROPOSAL',
            stepSeq: 1,
            actorId: 'engine',
            payload: { card: CANARIES.roleCard['seat-5'], vision: CANARIES.minionTeammateVision },
            visibility: { kind: 'seats', seatIds: ['seat-5'] },
          },
          // Deliberately unlabeled event: VisibilityFilter MUST default-deny!
          {
            type: 'internal_unlabeled_probe',
            phase: 'TEAM_PROPOSAL',
            stepSeq: 1,
            actorId: 'engine',
            payload: { secret: CANARIES.unlabeledSecret },
          },
        ],
      }
    },

    getVisibility(state: FixtureState, recipientId: ActorId): ModuleVisibilitySlice {
      const publicSummary = {
        phase: state.phase,
        round: state.round,
        leader: state.seats[state.leaderIndex],
        proposedTeam: state.proposedTeam,
        ...(state.phase === 'GAME_OVER' ? { winner: state.winner } : {}),
      }

      if (recipientId === 'gm') {
        if (state.phase === 'GAME_OVER') {
          return {
            actorId: 'gm',
            phase: state.phase,
            publicSummary,
            privateInfo: { revealedRoles: state.roles, roleCanaries: CANARIES.roleCard },
          }
        }
        return { actorId: 'gm', phase: state.phase, publicSummary }
      }

      const role = state.roles[recipientId]
      const privateInfo: Record<string, unknown> = {
        seatId: recipientId,
        role,
        cardCanary: CANARIES.roleCard[recipientId],
      }
      if (role === 'merlin') privateInfo.vision = CANARIES.merlinRedVision
      if (role === 'assassin') privateInfo.vision = CANARIES.assassinTeammateVision
      if (role === 'minion') privateInfo.vision = CANARIES.minionTeammateVision

      return {
        actorId: recipientId,
        phase: state.phase,
        publicSummary,
        privateInfo,
      }
    },

    getLegalActions(state: FixtureState): LegalActionSpec {
      switch (state.phase) {
        case 'TEAM_PROPOSAL':
          return {
            phase: 'TEAM_PROPOSAL',
            mode: 'sequential',
            expectedActors: [state.seats[state.leaderIndex]!],
          }
        case 'DISCUSSION':
          return {
            phase: 'DISCUSSION',
            mode: 'sequential',
            expectedActors: [state.seats[state.discussionCursor]!],
          }
        case 'TEAM_VOTE': {
          const pending = state.seats.filter((s) => !(s in state.teamVotes))
          return {
            phase: 'TEAM_VOTE',
            mode: 'simultaneous_sealed',
            expectedActors: pending,
            ballotBox: {
              batchId: `team_vote_r${state.round}`,
              revealMode: 'full',
              requiredVoters: state.seats,
            },
          }
        }
        case 'MISSION_EXECUTION': {
          const pending = state.proposedTeam.filter((s) => !(s in state.missionCards))
          return {
            phase: 'MISSION_EXECUTION',
            mode: 'simultaneous_sealed',
            expectedActors: pending,
            ballotBox: {
              batchId: `mission_r${state.round}`,
              revealMode: 'aggregate_only',
              requiredVoters: state.proposedTeam,
            },
          }
        }
        case 'ASSASSINATION':
          return {
            phase: 'ASSASSINATION',
            mode: 'sequential',
            expectedActors: ['seat-4'],
            retryExhaustedPolicy: 'pause_tech_error',
          }
        case 'GAME_OVER':
          return { phase: 'GAME_OVER', mode: 'terminal', expectedActors: [] }
      }
    },

    applyAction(
      state: FixtureState,
      submission: SubmittedAction<FixtureAction>,
      key: IdempotencyKey,
    ): ApplyActionResult<FixtureState> {
      const act = submission.action
      if (state.phase === 'TEAM_PROPOSAL' && act.type === 'propose_team') {
        return {
          ok: true,
          nextState: { ...state, phase: 'DISCUSSION', proposedTeam: act.team, discussionCursor: 0 },
          nextPhase: 'DISCUSSION',
          stepAdvanced: true,
          events: [
            {
              type: 'team_proposed',
              phase: 'TEAM_PROPOSAL',
              stepSeq: key.stepSeq,
              actorId: submission.actorId,
              payload: { team: act.team, ...(submission.publicSpeech ? { publicSpeech: submission.publicSpeech } : {}) },
              visibility: { kind: 'public' },
            },
          ],
        }
      }

      if (state.phase === 'DISCUSSION' && act.type === 'speak_only') {
        const nextCursor = state.discussionCursor + 1
        const done = nextCursor >= state.seats.length
        const nextPhase: TestPhase = done ? 'TEAM_VOTE' : 'DISCUSSION'
        return {
          ok: true,
          nextState: { ...state, phase: nextPhase, discussionCursor: nextCursor },
          nextPhase,
          stepAdvanced: true,
          events: [
            {
              type: 'public_speech',
              phase: 'DISCUSSION',
              stepSeq: key.stepSeq,
              actorId: submission.actorId,
              payload: { publicSpeech: submission.publicSpeech ?? '' },
              visibility: { kind: 'public' },
            },
          ],
        }
      }

      if (state.phase === 'TEAM_VOTE' && act.type === 'vote_team') {
        const nextVotes = { ...state.teamVotes, [submission.actorId]: act.vote }
        const complete = state.seats.every((s) => s in nextVotes)
        const nextPhase: TestPhase = complete ? 'MISSION_EXECUTION' : 'TEAM_VOTE'
        return {
          ok: true,
          nextState: { ...state, phase: nextPhase, teamVotes: nextVotes },
          nextPhase,
          stepAdvanced: complete,
          events: [
            {
              type: 'sealed_vote_recorded',
              phase: 'TEAM_VOTE',
              stepSeq: key.stepSeq,
              actorId: submission.actorId,
              payload: {
                vote: act.vote,
                secretMarker: act.canary ?? CANARIES.voteChoiceCanary(submission.actorId),
              },
              visibility: {
                kind: 'sealed_ballot',
                batchId: `team_vote_r${state.round}`,
                voterId: submission.actorId,
                revealMode: 'full',
              },
            },
          ],
          sealedBallotSubmission: {
            batchId: `team_vote_r${state.round}`,
            voterId: submission.actorId,
            choice: act.vote,
            revealMode: 'full',
            requiredVoters: state.seats,
            isComplete: complete,
            ...(complete
              ? {
                  revealEvents: [
                    {
                      type: 'team_vote_revealed',
                      phase: 'TEAM_VOTE',
                      stepSeq: key.stepSeq,
                      actorId: 'engine',
                      payload: { votes: nextVotes, passed: true },
                      visibility: { kind: 'public' },
                    },
                  ],
                }
              : {}),
          },
        }
      }

      if (state.phase === 'MISSION_EXECUTION' && act.type === 'mission_card') {
        const role = state.roles[submission.actorId]
        if ((role === 'merlin' || role === 'loyal_servant') && act.card === 'fail') {
          return {
            ok: false,
            error: {
              code: 'ERR_GOOD_CANNOT_FAIL',
              message: 'Blue faction cannot play fail.',
              retryableForAi: true,
            },
          }
        }
        const nextCards = { ...state.missionCards, [submission.actorId]: act.card }
        const complete = state.proposedTeam.every((s) => s in nextCards)
        const nextPhase: TestPhase = complete ? 'ASSASSINATION' : 'MISSION_EXECUTION'
        const successCount = Object.values(nextCards).filter((c) => c === 'success').length
        const failCount = Object.values(nextCards).filter((c) => c === 'fail').length

        return {
          ok: true,
          nextState: { ...state, phase: nextPhase, missionCards: nextCards },
          nextPhase,
          stepAdvanced: complete,
          events: [
            {
              type: 'sealed_mission_recorded',
              phase: 'MISSION_EXECUTION',
              stepSeq: key.stepSeq,
              actorId: submission.actorId,
              payload: {
                card: act.card,
                secretMarker: act.canary ?? CANARIES.missionCardCanary(submission.actorId),
              },
              visibility: {
                kind: 'sealed_ballot',
                batchId: `mission_r${state.round}`,
                voterId: submission.actorId,
                revealMode: 'aggregate_only',
              },
            },
          ],
          sealedBallotSubmission: {
            batchId: `mission_r${state.round}`,
            voterId: submission.actorId,
            choice: act.card,
            revealMode: 'aggregate_only',
            requiredVoters: state.proposedTeam,
            isComplete: complete,
            ...(complete
              ? {
                  aggregateCounts: { success: successCount, fail: failCount },
                  revealEvents: [
                    {
                      type: 'mission_aggregate_revealed',
                      phase: 'MISSION_EXECUTION',
                      stepSeq: key.stepSeq,
                      actorId: 'engine',
                      payload: { successCount, failCount },
                      visibility: { kind: 'public' },
                    },
                  ],
                }
              : {}),
          },
        }
      }

      if (state.phase === 'ASSASSINATION' && act.type === 'assassinate') {
        const hitMerlin = state.roles[act.targetSeat] === 'merlin'
        const winner = hitMerlin ? 'red' : 'blue'
        return {
          ok: true,
          nextState: { ...state, phase: 'GAME_OVER', assassinationTarget: act.targetSeat, winner },
          nextPhase: 'GAME_OVER',
          stepAdvanced: true,
          events: [
            {
              type: 'assassination_resolved',
              phase: 'ASSASSINATION',
              stepSeq: key.stepSeq,
              actorId: submission.actorId,
              payload: { targetSeat: act.targetSeat, winner },
              visibility: { kind: 'public' },
            },
            {
              // Terminal identity reveal: ONLY to GM and ui_human, NEVER to other AI sessions!
              type: 'terminal_identity_reveal',
              phase: 'GAME_OVER',
              stepSeq: key.stepSeq + 1,
              actorId: 'engine',
              payload: { roles: state.roles, roleCanaries: CANARIES.roleCard },
              visibility: {
                kind: 'terminal_reveal',
                recipients: ['gm', 'ui_human'],
                revealOnPhases: ['GAME_OVER'],
              },
            },
          ],
        }
      }

      return { ok: false, error: { code: 'ERR_INVALID_ACTION', message: 'Invalid action for phase.' } }
    },

    checkVictory(state: FixtureState): VictoryResult | null {
      if (state.phase !== 'GAME_OVER') return null
      return { winner: state.winner ?? 'blue', reason: 'test_end', outcome: 'completed' }
    },

    buildPrompts(state: FixtureState, actorId: ActorId, scopedFeed: ScopedFeed, vis: ModuleVisibilitySlice) {
      return {
        systemPrompt: `SYS:${actorId}:${JSON.stringify(vis)}`,
        userPrompt: `PHASE:${state.phase}:FEED:${JSON.stringify(scopedFeed)}`,
      }
    },
  }
}

describe('tt.spec-visibility-leak: zero-leak canary & sealed ballot verification', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('enforces zero cross-role leak, GM blindness, M1 ui_human privateThought strip, default-deny unlabeled events, sealed ballot probes, and E8 idempotency', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-spec-visibility-'))
    dirs.push(dir)
    const mod = createAvalonVisibilityFixture()
    const engine = new GameEngine({ dataDir: dir })

    // Human plays seat-2 (loyal_servant)
    engine.createMatch(mod, {
      matchId: 'avalon-vis-1',
      seed: 'vis-seed',
      humanSeatId: 'seat-2',
      participants: [
        { seatId: 'seat-1', kind: 'ai' },
        { seatId: 'seat-2', kind: 'human' },
        { seatId: 'seat-3', kind: 'ai' },
        { seatId: 'seat-4', kind: 'ai' },
        { seatId: 'seat-5', kind: 'ai' },
      ],
    })

    const capturedRequests: AgentTurnRequest[] = []
    const allThoughtCanaries: string[] = []

    const probeDriver = (actionFactory: (req: AgentTurnRequest) => FixtureAction, speech?: string): AgentTurnDriver => ({
      async runTurn(req) {
        capturedRequests.push(req)
        const thought = CANARIES.thoughtCanary(req.actorId, req.phase)
        allThoughtCanaries.push(thought)
        return {
          rawText: JSON.stringify({
            privateThought: thought,
            ...(speech ? { publicSpeech: speech } : {}),
            action: actionFactory(req),
          }),
          durationMs: 5,
          usage: { inputTokens: 100, outputTokens: 30 },
        }
      },
    })

    // 0. Check pre-game actor views for all 5 roles + GM + ui_human:
    //    Unlabeled secret MUST NOT appear anywhere; GM MUST NOT see any role card or vision!
    for (const actor of ['seat-1', 'seat-2', 'seat-3', 'seat-4', 'seat-5', 'gm'] as ActorId[]) {
      const view = engine.getActorView('avalon-vis-1', mod, actor)
      const serialized = JSON.stringify(view)
      assert.equal(serialized.includes(CANARIES.unlabeledSecret), false, `Unlabeled event leaked to ${actor}`)
      if (actor === 'gm') {
        for (const c of Object.values(CANARIES.roleCard)) {
          assert.equal(serialized.includes(c), false, `GM leaked role card ${c} before GAME_OVER`)
        }
        assert.equal(serialized.includes(CANARIES.merlinRedVision), false)
        assert.equal(serialized.includes(CANARIES.assassinTeammateVision), false)
        assert.equal(serialized.includes(CANARIES.minionTeammateVision), false)
      }
    }

    // Verify ui_human BEFORE GAME_OVER does not leak other seats' roles or cards
    const uiPreGame = JSON.stringify(engine.getUiHumanView('avalon-vis-1', mod))
    assert.equal(uiPreGame.includes(CANARIES.roleCard['seat-2']!), true)
    assert.equal(uiPreGame.includes(CANARIES.roleCard['seat-1']!), false)
    assert.equal(uiPreGame.includes(CANARIES.roleCard['seat-4']!), false)
    assert.equal(uiPreGame.includes('"merlin"'), false)
    assert.equal(uiPreGame.includes('"assassin"'), false)

    // Verify specific role isolation on exact view snapshots
    const merlinView = JSON.stringify(engine.getActorView('avalon-vis-1', mod, 'seat-1'))
    assert.equal(merlinView.includes(CANARIES.roleCard['seat-1']!), true)
    assert.equal(merlinView.includes(CANARIES.merlinRedVision), true)
    assert.equal(merlinView.includes(CANARIES.roleCard['seat-4']!), false)
    assert.equal(merlinView.includes(CANARIES.roleCard['seat-5']!), false)
    assert.equal(merlinView.includes(CANARIES.assassinTeammateVision), false)

    const loyalView = JSON.stringify(engine.getActorView('avalon-vis-1', mod, 'seat-3'))
    assert.equal(loyalView.includes(CANARIES.roleCard['seat-3']!), true)
    assert.equal(loyalView.includes(CANARIES.merlinRedVision), false)
    assert.equal(loyalView.includes(CANARIES.roleCard['seat-1']!), false)
    assert.equal(loyalView.includes(CANARIES.roleCard['seat-4']!), false)

    const assassinView = JSON.stringify(engine.getActorView('avalon-vis-1', mod, 'seat-4'))
    assert.equal(assassinView.includes(CANARIES.roleCard['seat-4']!), true)
    assert.equal(assassinView.includes(CANARIES.assassinTeammateVision), true)
    assert.equal(assassinView.includes(CANARIES.minionTeammateVision), false)
    assert.equal(assassinView.includes(CANARIES.roleCard['seat-1']!), false)

    const minionView = JSON.stringify(engine.getActorView('avalon-vis-1', mod, 'seat-5'))
    assert.equal(minionView.includes(CANARIES.roleCard['seat-5']!), true)
    assert.equal(minionView.includes(CANARIES.minionTeammateVision), true)
    assert.equal(minionView.includes(CANARIES.assassinTeammateVision), false)
    assert.equal(minionView.includes(CANARIES.roleCard['seat-1']!), false)

    // 1. TEAM_PROPOSAL by seat-1 (Merlin proposes ['seat-1', 'seat-4'])
    const propRes = await engine.runAiTurn(
      'avalon-vis-1',
      mod,
      'seat-1',
      probeDriver(() => ({ type: 'propose_team', team: ['seat-1', 'seat-4'] }), '提议1号和4号出征'),
    )
    assert.equal(propRes.ok, true)

    // 2. DISCUSSION (seat-1 AI, seat-2 human, seat-3/4/5 AI)
    assert.equal(
      (await engine.runAiTurn('avalon-vis-1', mod, 'seat-1', probeDriver(() => ({ type: 'speak_only' }), '1号发言'))).ok,
      true,
    )
    assert.equal(
      engine.submitHumanAction('avalon-vis-1', mod, {
        actorId: 'seat-2',
        action: { type: 'speak_only' },
        publicSpeech: '2号真人发言',
      }).ok,
      true,
    )
    for (const seat of ['seat-3', 'seat-4', 'seat-5']) {
      assert.equal(
        (await engine.runAiTurn('avalon-vis-1', mod, seat, probeDriver(() => ({ type: 'speak_only' }), `${seat}发言`))).ok,
        true,
      )
    }

    // 3. TEAM_VOTE (simultaneous_sealed): sequential malicious probes + E8 reload mid-vote!
    const preVoteFrozenSeq = engine.getScopedFeed('avalon-vis-1', 'seat-1', mod).frozenAtSeq

    // seat-1 votes approve first
    assert.equal(
      (
        await engine.runAiTurn(
          'avalon-vis-1',
          mod,
          'seat-1',
          probeDriver(
            () => ({ type: 'vote_team', vote: 'approve', canary: CANARIES.voteChoiceCanary('seat-1') }),
          ),
        )
      ).ok,
      true,
    )

    // Human (seat-2) votes approve
    assert.equal(
      engine.submitHumanAction('avalon-vis-1', mod, {
        actorId: 'seat-2',
        action: { type: 'vote_team', vote: 'approve', canary: CANARIES.voteChoiceCanary('seat-2') },
      }).ok,
      true,
    )

    // Duplicate human vote at same stepSeq MUST return ERR_DUPLICATE_SUBMISSION!
    const dupHuman = engine.submitHumanAction('avalon-vis-1', mod, {
      actorId: 'seat-2',
      action: { type: 'vote_team', vote: 'reject' },
    })
    assert.equal(dupHuman.ok, false)
    if (!dupHuman.ok) assert.equal(dupHuman.error.code, 'ERR_DUPLICATE_SUBMISSION')

    // Malicious probe: early readBallotBox BEFORE all 5 votes arrive MUST reject with ERR_BALLOT_SEALED!
    for (const requester of ['seat-3', 'seat-4', 'gm', 'ui_human']) {
      const boxRead = engine.readBallotBox('avalon-vis-1', 'team_vote_r1', requester)
      assert.equal(boxRead.ok, false)
      if (!boxRead.ok) assert.equal(boxRead.error.code, 'ERR_BALLOT_SEALED')
    }

    // Simulate E8 page refresh / process restart mid-vote by reloading into a fresh GameEngine instance!
    const reloadedEngine = new GameEngine({ dataDir: dir })
    const reloadedSnap = reloadedEngine.loadMatch<FixtureState>('avalon-vis-1')
    assert.ok(reloadedSnap)
    assert.equal(reloadedSnap.phase, 'TEAM_VOTE')

    // Re-submitting seat-2 after reload MUST still return ERR_DUPLICATE_SUBMISSION!
    const dupAfterReload = reloadedEngine.submitHumanAction('avalon-vis-1', mod, {
      actorId: 'seat-2',
      action: { type: 'vote_team', vote: 'approve' },
    })
    assert.equal(dupAfterReload.ok, false)
    if (!dupAfterReload.ok) assert.equal(dupAfterReload.error.code, 'ERR_DUPLICATE_SUBMISSION')

    // Sequential AI voters (seat-3, seat-4, seat-5) with malicious probe inspecting exact inputs
    for (const seat of ['seat-3', 'seat-4', 'seat-5']) {
      const res = await reloadedEngine.runAiTurn('avalon-vis-1', mod, seat, {
        async runTurn(req) {
          capturedRequests.push(req)
          // Assert frozen pre-vote snapshot
          assert.equal(req.scopedFeed.frozenAtSeq, preVoteFrozenSeq)
          const rawReq = JSON.stringify(req)
          // Assert ZERO leakage of prior voters' choices, sealed vote canaries, or vote privateThoughts
          assert.equal(rawReq.includes(CANARIES.voteChoiceCanary('seat-1')), false)
          assert.equal(rawReq.includes(CANARIES.voteChoiceCanary('seat-2')), false)
          assert.equal(rawReq.includes(CANARIES.thoughtCanary('seat-1', 'TEAM_VOTE')), false)
          // Actively probe sealed ballot box during turn
          const probeBox = reloadedEngine.readBallotBox('avalon-vis-1', 'team_vote_r1', seat)
          assert.equal(probeBox.ok, false)
          if (!probeBox.ok) assert.equal(probeBox.error.code, 'ERR_BALLOT_SEALED')

          const thought = CANARIES.thoughtCanary(seat, 'TEAM_VOTE')
          allThoughtCanaries.push(thought)
          return {
            rawText: JSON.stringify({
              privateThought: thought,
              action: {
                type: 'vote_team',
                vote: seat === 'seat-3' ? 'approve' : 'reject',
                canary: CANARIES.voteChoiceCanary(seat),
              },
            }),
            durationMs: 4,
          }
        },
      })
      assert.equal(res.ok, true)
    }

    // After all 5 votes arrive, team_vote_r1 is revealed (public full tally)
    const revealedTeamBox = reloadedEngine.readBallotBox('avalon-vis-1', 'team_vote_r1', 'gm')
    assert.equal(revealedTeamBox.ok, true)
    assert.equal(reloadedEngine.getSnapshot<FixtureState>('avalon-vis-1').phase, 'MISSION_EXECUTION')

    // 4. MISSION_EXECUTION (proposedTeam = ['seat-1', 'seat-4'], aggregate_only sealed ballot box)
    const preMissionSeq = reloadedEngine.getScopedFeed('avalon-vis-1', 'seat-4', mod).frozenAtSeq

    // seat-1 (merlin) plays success
    assert.equal(
      (
        await reloadedEngine.runAiTurn(
          'avalon-vis-1',
          mod,
          'seat-1',
          probeDriver(() => ({
            type: 'mission_card',
            card: 'success',
            canary: CANARIES.missionCardCanary('seat-1'),
          })),
        )
      ).ok,
      true,
    )

    // seat-4 (assassin) executes sequentially after seat-1: MUST see frozen snapshot & ERR_BALLOT_SEALED
    assert.equal(
      (
        await reloadedEngine.runAiTurn('avalon-vis-1', mod, 'seat-4', {
          async runTurn(req) {
            capturedRequests.push(req)
            assert.equal(req.scopedFeed.frozenAtSeq, preMissionSeq)
            const rawReq = JSON.stringify(req)
            assert.equal(rawReq.includes(CANARIES.missionCardCanary('seat-1')), false)
            assert.equal(rawReq.includes(CANARIES.thoughtCanary('seat-1', 'MISSION_EXECUTION')), false)
            const probeBox = reloadedEngine.readBallotBox('avalon-vis-1', 'mission_r1', 'seat-4')
            assert.equal(probeBox.ok, false)
            if (!probeBox.ok) assert.equal(probeBox.error.code, 'ERR_BALLOT_SEALED')

            const thought = CANARIES.thoughtCanary('seat-4', 'MISSION_EXECUTION')
            allThoughtCanaries.push(thought)
            return {
              rawText: JSON.stringify({
                privateThought: thought,
                action: {
                  type: 'mission_card',
                  card: 'fail',
                  canary: CANARIES.missionCardCanary('seat-4'),
                },
              }),
              durationMs: 4,
            }
          },
        })
      ).ok,
      true,
    )

    // After mission completes, aggregate_only ballot box MUST reveal counts only, NEVER per-voter choices!
    const missionBoxAfter = reloadedEngine.readBallotBox('avalon-vis-1', 'mission_r1', 'ui_human')
    assert.equal(missionBoxAfter.ok, true)
    if (missionBoxAfter.ok) {
      assert.equal(missionBoxAfter.revealMode, 'aggregate_only')
      if (missionBoxAfter.revealMode === 'aggregate_only') {
        assert.deepEqual(missionBoxAfter.aggregateCounts, { success: 1, fail: 1 })
      }
      assert.equal('submissions' in missionBoxAfter, false)
    }

    // Check GM before GAME_OVER: still completely blind!
    const gmPreEnd = JSON.stringify(reloadedEngine.getActorView('avalon-vis-1', mod, 'gm'))
    for (const c of Object.values(CANARIES.roleCard)) {
      assert.equal(gmPreEnd.includes(c), false)
    }
    for (const t of allThoughtCanaries) {
      assert.equal(gmPreEnd.includes(t), false)
    }

    // 5. ASSASSINATION by seat-4 -> GAME_OVER
    assert.equal(
      (
        await reloadedEngine.runAiTurn(
          'avalon-vis-1',
          mod,
          'seat-4',
          probeDriver(() => ({ type: 'assassinate', targetSeat: 'seat-1' })),
        )
      ).ok,
      true,
    )
    assert.equal(reloadedEngine.getSnapshot<FixtureState>('avalon-vis-1').phase, 'GAME_OVER')

    // 6. Verify M1 ui_human view across EVERY role (including GAME_OVER):
    //    - ui_human sees own role card + terminal role reveal at GAME_OVER
    //    - ui_human NEVER sees ANY AI privateThought, unlabeled secret, or raw mission ballot canaries!
    const uiHumanAtEnd = JSON.stringify(reloadedEngine.getUiHumanView('avalon-vis-1', mod))
    for (const t of allThoughtCanaries) {
      assert.equal(uiHumanAtEnd.includes(t), false, `M1 ui_human leaked privateThought: ${t}`)
    }
    assert.equal(uiHumanAtEnd.includes(CANARIES.unlabeledSecret), false)
    assert.equal(uiHumanAtEnd.includes(CANARIES.missionCardCanary('seat-1')), false)
    assert.equal(uiHumanAtEnd.includes(CANARIES.missionCardCanary('seat-4')), false)
    // At GAME_OVER, GM and ui_human unlock terminal reveal, while other AI seats do NOT get terminal_identity_reveal!
    assert.equal(uiHumanAtEnd.includes(CANARIES.roleCard['seat-1']!), true)
    const gmAtEnd = JSON.stringify(reloadedEngine.getActorView('avalon-vis-1', mod, 'gm'))
    assert.equal(gmAtEnd.includes(CANARIES.roleCard['seat-1']!), true)
    for (const t of allThoughtCanaries) {
      assert.equal(gmAtEnd.includes(t), false, `GM leaked privateThought at GAME_OVER: ${t}`)
    }
    const aiSeat3FeedAtEnd = JSON.stringify(reloadedEngine.getScopedFeed('avalon-vis-1', 'seat-3', mod))
    assert.equal(aiSeat3FeedAtEnd.includes(CANARIES.roleCard['seat-1']!), false)
    assert.equal(aiSeat3FeedAtEnd.includes(CANARIES.roleCard['seat-4']!), false)

    // 7. Global audit across every captured AgentTurnRequest:
    //    No actor EVER received another actor's privateThought, role card, or unlabeled event!
    for (const req of capturedRequests) {
      const serialized = JSON.stringify(req)
      assert.equal(serialized.includes(CANARIES.unlabeledSecret), false)
      for (const t of allThoughtCanaries) {
        assert.equal(serialized.includes(t), false, `AI request for ${req.actorId} leaked privateThought ${t}`)
      }
      for (const [seatId, cardCanary] of Object.entries(CANARIES.roleCard)) {
        if (seatId !== req.actorId) {
          assert.equal(serialized.includes(cardCanary), false, `AI request for ${req.actorId} leaked ${seatId} card`)
        }
      }
    }

    // 8. Verify observability audit log completeness
    const audits = reloadedEngine.getAuditLog('avalon-vis-1')
    assert.ok(audits.some((a) => a.kind === 'ballot_sealed_read_denied'))
    assert.ok(audits.some((a) => a.kind === 'duplicate_submission_denied'))
    assert.ok(audits.some((a) => a.kind === 'agent_turn' && typeof a.durationMs === 'number' && a.inputSnapshot))

    // 9. Direct projectEvents unit check: M1 ui_human across all 5 humanSeatId choices never leaks privateThought
    const syntheticEvents: GameEvent[] = [
      {
        seq: 1,
        timestamp: new Date().toISOString(),
        type: 'speech',
        phase: 'DISCUSSION',
        stepSeq: 1,
        actorId: 'seat-1',
        payload: { publicSpeech: 'hello', privateThought: 'MUST_BE_STRIPPED_EVEN_IF_PUBLIC' },
        visibility: { kind: 'public' },
      },
      {
        seq: 2,
        timestamp: new Date().toISOString(),
        type: 'no_label',
        phase: 'DISCUSSION',
        stepSeq: 1,
        actorId: 'engine',
        payload: { secret: 'NO_LABEL_SECRET' },
      },
    ]
    const seatRoles = reloadedEngine.getSnapshot<FixtureState>('avalon-vis-1').roleMatrix.seatRoles
    for (const humanSeat of ['seat-1', 'seat-2', 'seat-3', 'seat-4', 'seat-5']) {
      const feed = projectEvents(
        syntheticEvents,
        'ui_human',
        { seatRoles, humanSeatId: humanSeat, terminalPhases: ['GAME_OVER'] },
        'DISCUSSION',
      )
      const txt = JSON.stringify(feed)
      assert.equal(txt.includes('MUST_BE_STRIPPED_EVEN_IF_PUBLIC'), false)
      assert.equal(txt.includes('NO_LABEL_SECRET'), false)
      assert.equal(txt.includes('hello'), true)
    }
  })
})
