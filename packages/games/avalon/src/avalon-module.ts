/**
 * 5-player minimal Avalon GameModule implementation.
 * Deterministic rules, blind GM, sealed ballots, leader rotation invariant,
 * human rejection vs AI fallback helpers, and E1-E9 error codes.
 */

import { deterministicPick, hashSeedStep } from '../../../engine/src/determinism.ts'
import type {
  ActorId,
  ApplyActionResult,
  EngineError,
  GameModule,
  IdempotencyKey,
  LegalActionSpec,
  MatchConfig,
  ModuleSetupResult,
  ModuleVisibilitySlice,
  NewGameEvent,
  PromptBundle,
  ScopedFeed,
  SubmittedAction,
  VictoryResult,
} from '../../../engine/src/types.ts'
import { AVALON_AI_PERSONAS, buildAvalonPrompts } from './prompts.ts'
import {
  AVALON_SEATS,
  factionOfRole,
  MAX_REJECT_STREAK,
  MISSION_TEAM_SIZES,
  WINS_TO_END,
  type AvalonAction,
  type AvalonFaction,
  type AvalonRole,
  type AvalonRoundRecord,
  type AvalonSeatId,
  type AvalonState,
} from './types.ts'

const ROLE_POOL: readonly AvalonRole[] = [
  'merlin',
  'loyal_servant',
  'loyal_servant',
  'assassin',
  'minion',
]

function isValidSeat(seat: unknown): seat is AvalonSeatId {
  return typeof seat === 'string' && (AVALON_SEATS as readonly string[]).includes(seat)
}

function shuffleRolesDeterministically(seed: string): Record<AvalonSeatId, AvalonRole> {
  const pool: AvalonRole[] = [...ROLE_POOL]
  for (let i = pool.length - 1; i > 0; i--) {
    const j = hashSeedStep(seed, i, 'avalon_role_shuffle') % (i + 1)
    const tmp = pool[i]!
    pool[i] = pool[j]!
    pool[j] = tmp
  }
  return {
    'seat-1': pool[0]!,
    'seat-2': pool[1]!,
    'seat-3': pool[2]!,
    'seat-4': pool[3]!,
    'seat-5': pool[4]!,
  }
}

function generateTeamCombinations(size: number): AvalonSeatId[][] {
  const results: AvalonSeatId[][] = []
  const current: AvalonSeatId[] = []
  const dfs = (start: number) => {
    if (current.length === size) {
      results.push([...current])
      return
    }
    for (let i = start; i < AVALON_SEATS.length; i++) {
      current.push(AVALON_SEATS[i]!)
      dfs(i + 1)
      current.pop()
    }
  }
  dfs(0)
  return results
}

function findRoleSeats(roles: Record<AvalonSeatId, AvalonRole>, target: AvalonRole): AvalonSeatId[] {
  return AVALON_SEATS.filter((s) => roles[s] === target)
}

function findRedSeats(roles: Record<AvalonSeatId, AvalonRole>): AvalonSeatId[] {
  return AVALON_SEATS.filter((s) => factionOfRole(roles[s]) === 'red')
}

function findBlueSeats(roles: Record<AvalonSeatId, AvalonRole>): AvalonSeatId[] {
  return AVALON_SEATS.filter((s) => factionOfRole(roles[s]) === 'blue')
}

function buildClockwiseDiscussionOrder(leaderIndex: number): AvalonSeatId[] {
  return [0, 1, 2, 3, 4].map((offset) => AVALON_SEATS[(leaderIndex + offset) % AVALON_SEATS.length]!)
}

export class AvalonGameModule implements GameModule<AvalonState, AvalonAction> {
  readonly id = 'avalon-5p'

  // design: avalon#c.avalon-5p-rules
  setup(config: MatchConfig): ModuleSetupResult<AvalonState> {
    const roles = shuffleRolesDeterministically(config.seed)
    const humanSeatId: AvalonSeatId = isValidSeat(config.humanSeatId)
      ? config.humanSeatId
      : deterministicPick(AVALON_SEATS, config.seed, 0, 'avalon_human_seat')

    const seatNames: Record<AvalonSeatId, string> = {
      'seat-1': AVALON_AI_PERSONAS['seat-1'].displayName,
      'seat-2': AVALON_AI_PERSONAS['seat-2'].displayName,
      'seat-3': AVALON_AI_PERSONAS['seat-3'].displayName,
      'seat-4': AVALON_AI_PERSONAS['seat-4'].displayName,
      'seat-5': AVALON_AI_PERSONAS['seat-5'].displayName,
    }
    for (const p of config.participants) {
      if (isValidSeat(p.seatId) && p.displayName) {
        seatNames[p.seatId] = p.displayName
      }
    }

    const skipSetupGm = config.options?.skipSetupGm === true
    const initialPhase = skipSetupGm ? 'TEAM_PROPOSAL' : 'SETUP'

    // Initial leader is fixed at seat-1 (leaderIndex = 0)
    const state: AvalonState = {
      phase: initialPhase,
      questRound: 1,
      rejectStreak: 0,
      leaderIndex: 0,
      roles,
      humanSeatId,
      seatNames,
      proposedTeam: [],
      discussionOrder: buildClockwiseDiscussionOrder(0),
      discussionCursor: 0,
      voteBatchSeq: 1,
      teamVotes: {},
      missionCards: {},
      blueWins: 0,
      redWins: 0,
      roundHistory: [],
      voteHistory: [],
    }

    const redSeatsSorted = findRedSeats(roles) // Always in seat-1..seat-5 order; never reveals assassin vs minion
    const initialEvents: NewGameEvent[] = [
      {
        type: 'match_initialized',
        phase: initialPhase,
        stepSeq: 1,
        actorId: 'engine',
        payload: {
          seats: [...AVALON_SEATS],
          seatNames,
          questRound: 1,
          rejectStreak: 0,
          leaderSeat: 'seat-1',
          missionTeamSizes: [...MISSION_TEAM_SIZES],
        },
        visibility: { kind: 'public' },
      },
    ]

    for (const seat of AVALON_SEATS) {
      const role = roles[seat]
      const faction = factionOfRole(role)
      const payload: Record<string, unknown> = {
        seatId: seat,
        role,
        faction,
      }
      if (role === 'merlin') {
        payload.redSeats = redSeatsSorted
      } else if (faction === 'red') {
        payload.teammateSeats = redSeatsSorted.filter((s) => s !== seat)
      }
      initialEvents.push({
        type: 'private_role_card',
        phase: initialPhase,
        stepSeq: 1,
        actorId: 'engine',
        payload,
        visibility: { kind: 'seats', seatIds: [seat] },
      })
    }

    return {
      state,
      phase: initialPhase,
      roleMatrix: {
        seatRoles: roles,
        humanSeatId,
        terminalPhases: ['GAME_OVER'],
      },
      initialEvents,
    }
  }

  // design: avalon#inv.gm-blind
  getVisibility(state: AvalonState, recipientId: ActorId): ModuleVisibilitySlice {
    const currentMissionSize = MISSION_TEAM_SIZES[state.questRound - 1] ?? 3
    const publicSummary: Record<string, unknown> = {
      phase: state.phase,
      questRound: state.questRound,
      rejectStreak: state.rejectStreak,
      leaderIndex: state.leaderIndex,
      leaderSeat: AVALON_SEATS[state.leaderIndex]!,
      missionTeamSizes: [...MISSION_TEAM_SIZES],
      currentMissionSize,
      seatNames: state.seatNames,
      proposedTeam: [...state.proposedTeam],
      blueWins: state.blueWins,
      redWins: state.redWins,
      roundHistory: state.roundHistory,
      voteHistory: state.voteHistory,
      submittedVoteSeats: Object.keys(state.teamVotes),
      submittedMissionSeats: Object.keys(state.missionCards),
      ...(state.assassinationSubStep ? { assassinationSubStep: state.assassinationSubStep } : {}),
      ...(state.minionAdvice ? { minionAdvice: state.minionAdvice } : {}),
      ...(state.assassinationResult ? { assassinationResult: state.assassinationResult } : {}),
      ...(state.winner ? { winner: state.winner, winReason: state.winReason } : {}),
    }

    if (recipientId === 'gm') {
      if (state.phase === 'GAME_OVER') {
        return {
          actorId: 'gm',
          phase: state.phase,
          publicSummary,
          privateInfo: {
            revealedRoles: { ...state.roles },
            humanSeatId: state.humanSeatId,
          },
        }
      }
      return {
        actorId: 'gm',
        phase: state.phase,
        publicSummary,
      }
    }

    if (!isValidSeat(recipientId)) {
      return {
        actorId: recipientId,
        phase: state.phase,
        publicSummary,
      }
    }

    const role = state.roles[recipientId]
    const faction = factionOfRole(role)
    const redSeatsSorted = findRedSeats(state.roles)
    const privateInfo: Record<string, unknown> = {
      seatId: recipientId,
      role,
      faction,
    }
    if (role === 'merlin') {
      privateInfo.redSeats = redSeatsSorted
    } else if (faction === 'red') {
      privateInfo.teammateSeats = redSeatsSorted.filter((s) => s !== recipientId)
    }

    if (state.phase === 'ASSASSINATION' && role === 'assassin') {
      privateInfo.legalAssassinationTargets = findBlueSeats(state.roles)
    }

    return {
      actorId: recipientId,
      phase: state.phase,
      publicSummary,
      privateInfo,
    }
  }

  getLegalActions(state: AvalonState): LegalActionSpec {
    switch (state.phase) {
      case 'SETUP':
        return {
          phase: 'SETUP',
          mode: 'sequential',
          expectedActors: ['gm'],
          retryExhaustedPolicy: 'fallback',
        }

      case 'TEAM_PROPOSAL': {
        const leader = AVALON_SEATS[state.leaderIndex]!
        return {
          phase: 'TEAM_PROPOSAL',
          mode: 'sequential',
          expectedActors: [leader],
          retryExhaustedPolicy: 'fallback',
          maxInvalidActionRetries: 2,
          metadata: {
            questRound: state.questRound,
            requiredTeamSize: MISSION_TEAM_SIZES[state.questRound - 1],
          },
        }
      }

      case 'DISCUSSION': {
        const speaker = state.discussionOrder[state.discussionCursor]!
        return {
          phase: 'DISCUSSION',
          mode: 'sequential',
          expectedActors: [speaker],
          retryExhaustedPolicy: 'fallback',
          maxInvalidActionRetries: 2,
        }
      }

      case 'TEAM_VOTE': {
        const pending = AVALON_SEATS.filter((s) => state.teamVotes[s] === undefined)
        return {
          phase: 'TEAM_VOTE',
          mode: 'simultaneous_sealed',
          expectedActors: pending,
          retryExhaustedPolicy: 'fallback',
          ballotBox: {
            batchId: `team_vote_r${state.questRound}_b${state.voteBatchSeq}`,
            revealMode: 'full',
            requiredVoters: [...AVALON_SEATS],
          },
        }
      }

      case 'MISSION_EXECUTION': {
        const pending = state.proposedTeam.filter((s) => state.missionCards[s] === undefined)
        return {
          phase: 'MISSION_EXECUTION',
          mode: 'simultaneous_sealed',
          expectedActors: pending,
          retryExhaustedPolicy: 'fallback',
          ballotBox: {
            batchId: `mission_r${state.questRound}_b${state.voteBatchSeq}`,
            revealMode: 'aggregate_only',
            requiredVoters: [...state.proposedTeam],
          },
        }
      }

      case 'ASSASSINATION': {
        if (state.assassinationSubStep === 'minion_advice') {
          const minion = findRoleSeats(state.roles, 'minion')[0]!
          return {
            phase: 'ASSASSINATION',
            mode: 'sequential',
            expectedActors: [minion],
            retryExhaustedPolicy: 'pause_tech_error',
            maxInvalidActionRetries: 2,
            metadata: { subStep: 'minion_advice' },
          }
        }
        const assassin = findRoleSeats(state.roles, 'assassin')[0]!
        return {
          phase: 'ASSASSINATION',
          mode: 'sequential',
          expectedActors: [assassin],
          retryExhaustedPolicy: 'pause_tech_error',
          maxInvalidActionRetries: 2,
          metadata: {
            subStep: 'assassin_strike',
            legalTargets: findBlueSeats(state.roles),
          },
        }
      }

      case 'GAME_OVER':
        return {
          phase: 'GAME_OVER',
          mode: 'terminal',
          expectedActors: [],
        }
    }
  }

  // design: avalon#inv.deterministic-adjudication
  applyAction(
    state: AvalonState,
    submission: SubmittedAction<AvalonAction>,
    key: IdempotencyKey,
  ): ApplyActionResult<AvalonState> {
    const legal = this.getLegalActions(state)
    if (!legal.expectedActors.includes(submission.actorId)) {
      return {
        ok: false,
        error: {
          code: 'ERR_NOT_EXPECTED_ACTOR',
          message: `Actor '${submission.actorId}' cannot act in phase '${state.phase}'.`,
        },
      }
    }

    const act = submission.action

    // 1. SETUP -> TEAM_PROPOSAL (leaderIndex remains 0)
    if (state.phase === 'SETUP') {
      if (act.type !== 'speak_only') {
        return {
          ok: false,
          error: {
            code: 'ERR_INVALID_ACTION',
            message: 'GM must emit speak_only during SETUP.',
            retryableForAi: true,
          },
        }
      }
      return {
        ok: true,
        nextState: { ...state, phase: 'TEAM_PROPOSAL' },
        nextPhase: 'TEAM_PROPOSAL',
        stepAdvanced: true,
        events: [
          {
            type: 'gm_narration',
            phase: 'SETUP',
            stepSeq: key.stepSeq,
            actorId: 'gm',
            payload: { publicSpeech: submission.publicSpeech ?? '对局开始，请 1 号队长提议出征队伍。' },
            visibility: { kind: 'public' },
          },
        ],
      }
    }

    // 2. TEAM_PROPOSAL (E1) -> DISCUSSION (leaderIndex unchanged)
    // design: avalon#vr.e1-proposal
    if (state.phase === 'TEAM_PROPOSAL') {
      if (act.type !== 'propose_team' || !Array.isArray(act.team)) {
        return {
          ok: false,
          error: {
            code: 'ERR_INVALID_PROPOSAL',
            message: '队长必须提交 propose_team 行动与出征座位列表。',
            retryableForAi: true,
          },
        }
      }
      const requiredSize = MISSION_TEAM_SIZES[state.questRound - 1]!
      const unique = new Set(act.team)
      if (
        act.team.length !== requiredSize ||
        unique.size !== act.team.length ||
        !act.team.every((s) => isValidSeat(s))
      ) {
        return {
          ok: false,
          error: {
            code: 'ERR_INVALID_PROPOSAL',
            message: `第 ${state.questRound} 轮必须选择 ${requiredSize} 个不重复的合法座位（seat-1..seat-5）。`,
            retryableForAi: true,
          },
        }
      }

      const team = [...act.team]
      const discussionOrder = buildClockwiseDiscussionOrder(state.leaderIndex)
      return {
        ok: true,
        nextState: {
          ...state,
          phase: 'DISCUSSION',
          proposedTeam: team,
          discussionOrder,
          discussionCursor: 0,
        },
        nextPhase: 'DISCUSSION',
        stepAdvanced: true,
        events: [
          {
            type: 'team_proposed',
            phase: 'TEAM_PROPOSAL',
            stepSeq: key.stepSeq,
            actorId: submission.actorId,
            payload: {
              questRound: state.questRound,
              proposalAttempt: state.rejectStreak + 1,
              team,
              ...(submission.publicSpeech ? { publicSpeech: submission.publicSpeech } : {}),
            },
            visibility: { kind: 'public' },
          },
        ],
      }
    }

    // 3. DISCUSSION -> TEAM_VOTE (leaderIndex unchanged)
    if (state.phase === 'DISCUSSION') {
      if (act.type !== 'speak_only') {
        return {
          ok: false,
          error: {
            code: 'ERR_INVALID_ACTION',
            message: '发言阶段必须提交 speak_only 行动。',
            retryableForAi: true,
          },
        }
      }
      const speech = (submission.publicSpeech ?? '').trim()
      if (speech.length === 0) {
        return {
          ok: false,
          error: {
            code: 'ERR_INVALID_ACTION',
            message: '公开发言内容不能为空。',
            retryableForAi: true,
          },
        }
      }

      const nextCursor = state.discussionCursor + 1
      const done = nextCursor >= state.discussionOrder.length
      const nextPhase = done ? 'TEAM_VOTE' : 'DISCUSSION'
      return {
        ok: true,
        nextState: {
          ...state,
          phase: nextPhase,
          discussionCursor: nextCursor,
          ...(done ? { teamVotes: {} } : {}),
        },
        nextPhase,
        stepAdvanced: true,
        events: [
          {
            type: 'public_speech',
            phase: 'DISCUSSION',
            stepSeq: key.stepSeq,
            actorId: submission.actorId,
            payload: {
              questRound: state.questRound,
              publicSpeech: speech,
            },
            visibility: { kind: 'public' },
          },
        ],
      }
    }

    // 4. TEAM_VOTE (c.sync-secret-voting, E4, inv.leader-rotation)
    // design: avalon#c.sync-secret-voting
    if (state.phase === 'TEAM_VOTE') {
      if (act.type !== 'vote' || (act.vote !== 'approve' && act.vote !== 'reject')) {
        return {
          ok: false,
          error: {
            code: 'ERR_INVALID_ACTION',
            message: '组队投票必须显式选择 approve 或 reject，禁止弃权。',
            retryableForAi: true,
          },
        }
      }
      const voter = submission.actorId as AvalonSeatId
      const batchId = `team_vote_r${state.questRound}_b${state.voteBatchSeq}`
      const nextVotes: Partial<Record<AvalonSeatId, 'approve' | 'reject'>> = {
        ...state.teamVotes,
        [voter]: act.vote,
      }
      const isComplete = AVALON_SEATS.every((s) => nextVotes[s] !== undefined)

      if (!isComplete) {
        return {
          ok: true,
          nextState: {
            ...state,
            teamVotes: nextVotes,
          },
          nextPhase: 'TEAM_VOTE',
          stepAdvanced: false,
          events: [
            {
              type: 'sealed_team_vote',
              phase: 'TEAM_VOTE',
              stepSeq: key.stepSeq,
              actorId: voter,
              payload: { vote: act.vote },
              visibility: {
                kind: 'sealed_ballot',
                batchId,
                voterId: voter,
                revealMode: 'full',
              },
            },
          ],
          sealedBallotSubmission: {
            batchId,
            voterId: voter,
            choice: act.vote,
            revealMode: 'full',
            requiredVoters: [...AVALON_SEATS],
            isComplete: false,
          },
        }
      }

      const fullVotes = nextVotes as Record<AvalonSeatId, 'approve' | 'reject'>
      const approveCount = AVALON_SEATS.filter((s) => fullVotes[s] === 'approve').length
      const rejectCount = AVALON_SEATS.length - approveCount
      const passed = approveCount >= 3
      const voteRecord = {
        round: state.questRound,
        proposalAttempt: state.rejectStreak + 1,
        leaderSeat: AVALON_SEATS[state.leaderIndex]!,
        team: [...state.proposedTeam],
        votes: fullVotes,
        approveCount,
        rejectCount,
        passed,
      }
      const nextVoteHistory = [...state.voteHistory, voteRecord]

      const revealEvents: NewGameEvent[] = [
        {
          type: 'team_vote_revealed',
          phase: 'TEAM_VOTE',
          stepSeq: key.stepSeq,
          actorId: 'engine',
          payload: voteRecord as unknown as Record<string, unknown>,
          visibility: { kind: 'public' },
        },
      ]

      if (passed) {
        return {
          ok: true,
          nextState: {
            ...state,
            phase: 'MISSION_EXECUTION',
            teamVotes: fullVotes,
            voteHistory: nextVoteHistory,
            missionCards: {},
          },
          nextPhase: 'MISSION_EXECUTION',
          stepAdvanced: true,
          events: [
            {
              type: 'sealed_team_vote',
              phase: 'TEAM_VOTE',
              stepSeq: key.stepSeq,
              actorId: voter,
              payload: { vote: act.vote },
              visibility: { kind: 'sealed_ballot', batchId, voterId: voter, revealMode: 'full' },
            },
          ],
          sealedBallotSubmission: {
            batchId,
            voterId: voter,
            choice: act.vote,
            revealMode: 'full',
            requiredVoters: [...AVALON_SEATS],
            isComplete: true,
            revealEvents,
          },
        }
      }

      // Rejected: increment rejectStreak; 5th reject -> immediate red win!
      const nextRejectStreak = state.rejectStreak + 1
      if (nextRejectStreak >= MAX_REJECT_STREAK) {
        const nextRoundHistory = state.roundHistory
        revealEvents.push({
          type: 'terminal_identity_reveal',
          phase: 'GAME_OVER',
          stepSeq: key.stepSeq + 1,
          actorId: 'engine',
          payload: {
            winner: 'red',
            winReason: 'five_consecutive_rejections',
            roles: { ...state.roles },
            roundHistory: nextRoundHistory,
          },
          visibility: {
            kind: 'terminal_reveal',
            recipients: ['gm', 'ui_human'],
            revealOnPhases: ['GAME_OVER'],
          },
        })
        return {
          ok: true,
          nextState: {
            ...state,
            phase: 'GAME_OVER',
            rejectStreak: nextRejectStreak,
            teamVotes: fullVotes,
            voteHistory: nextVoteHistory,
            winner: 'red',
            winReason: 'five_consecutive_rejections',
          },
          nextPhase: 'GAME_OVER',
          stepAdvanced: true,
          events: [
            {
              type: 'sealed_team_vote',
              phase: 'TEAM_VOTE',
              stepSeq: key.stepSeq,
              actorId: voter,
              payload: { vote: act.vote },
              visibility: { kind: 'sealed_ballot', batchId, voterId: voter, revealMode: 'full' },
            },
          ],
          sealedBallotSubmission: {
            batchId,
            voterId: voter,
            choice: act.vote,
            revealMode: 'full',
            requiredVoters: [...AVALON_SEATS],
            isComplete: true,
            revealEvents,
          },
        }
      }

      // Leader rotation case 1: TEAM_VOTE rejected and rejectStreak < 5 -> (leaderIndex + 1) % 5
      // design: avalon#inv.leader-rotation
      const nextLeaderIndex = (state.leaderIndex + 1) % AVALON_SEATS.length
      return {
        ok: true,
        nextState: {
          ...state,
          phase: 'TEAM_PROPOSAL',
          rejectStreak: nextRejectStreak,
          leaderIndex: nextLeaderIndex,
          proposedTeam: [],
          teamVotes: {},
          voteBatchSeq: state.voteBatchSeq + 1,
          voteHistory: nextVoteHistory,
        },
        nextPhase: 'TEAM_PROPOSAL',
        stepAdvanced: true,
        events: [
          {
            type: 'sealed_team_vote',
            phase: 'TEAM_VOTE',
            stepSeq: key.stepSeq,
            actorId: voter,
            payload: { vote: act.vote },
            visibility: { kind: 'sealed_ballot', batchId, voterId: voter, revealMode: 'full' },
          },
        ],
        sealedBallotSubmission: {
          batchId,
          voterId: voter,
          choice: act.vote,
          revealMode: 'full',
          requiredVoters: [...AVALON_SEATS],
          isComplete: true,
          revealEvents,
        },
      }
    }

    // 5. MISSION_EXECUTION (aggregate_only sealed box, E2)
    // design: avalon#vr.e2-blue-fail
    if (state.phase === 'MISSION_EXECUTION') {
      if (act.type !== 'mission' || (act.card !== 'success' && act.card !== 'fail')) {
        return {
          ok: false,
          error: {
            code: 'ERR_INVALID_ACTION',
            message: '任务执行阶段必须选择 success 或 fail。',
            retryableForAi: true,
          },
        }
      }
      const voter = submission.actorId as AvalonSeatId
      const faction = factionOfRole(state.roles[voter])
      if (faction === 'blue' && act.card === 'fail') {
        return {
          ok: false,
          error: {
            code: 'ERR_GOOD_CANNOT_FAIL',
            message: '蓝方玩家禁止投任务失败牌（fail），请改投 success。',
            retryableForAi: true,
          },
        }
      }

      const batchId = `mission_r${state.questRound}_b${state.voteBatchSeq}`
      const nextCards: Partial<Record<AvalonSeatId, 'success' | 'fail'>> = {
        ...state.missionCards,
        [voter]: act.card,
      }
      const isComplete = state.proposedTeam.every((s) => nextCards[s] !== undefined)

      if (!isComplete) {
        return {
          ok: true,
          nextState: {
            ...state,
            missionCards: nextCards,
          },
          nextPhase: 'MISSION_EXECUTION',
          stepAdvanced: false,
          events: [
            {
              type: 'sealed_mission_card',
              phase: 'MISSION_EXECUTION',
              stepSeq: key.stepSeq,
              actorId: voter,
              payload: { card: act.card },
              visibility: {
                kind: 'sealed_ballot',
                batchId,
                voterId: voter,
                revealMode: 'aggregate_only',
              },
            },
          ],
          sealedBallotSubmission: {
            batchId,
            voterId: voter,
            choice: act.card,
            revealMode: 'aggregate_only',
            requiredVoters: [...state.proposedTeam],
            isComplete: false,
          },
        }
      }

      const successCount = state.proposedTeam.filter((s) => nextCards[s] === 'success').length
      const failCount = state.proposedTeam.length - successCount
      const roundWinner: AvalonFaction = failCount >= 1 ? 'red' : 'blue'
      const nextBlueWins = state.blueWins + (roundWinner === 'blue' ? 1 : 0)
      const nextRedWins = state.redWins + (roundWinner === 'red' ? 1 : 0)
      const roundRecord: AvalonRoundRecord = {
        round: state.questRound,
        teamSize: state.proposedTeam.length,
        team: [...state.proposedTeam],
        successCount,
        failCount,
        winner: roundWinner,
      }
      const nextRoundHistory = [...state.roundHistory, roundRecord]

      const revealEvents: NewGameEvent[] = [
        {
          type: 'mission_result_revealed',
          phase: 'MISSION_EXECUTION',
          stepSeq: key.stepSeq,
          actorId: 'engine',
          // Never include per-voter card mapping!
          payload: roundRecord as unknown as Record<string, unknown>,
          visibility: { kind: 'public' },
        },
      ]

      if (nextRedWins >= WINS_TO_END) {
        revealEvents.push({
          type: 'terminal_identity_reveal',
          phase: 'GAME_OVER',
          stepSeq: key.stepSeq + 1,
          actorId: 'engine',
          payload: {
            winner: 'red',
            winReason: 'red_three_missions',
            roles: { ...state.roles },
            roundHistory: nextRoundHistory,
          },
          visibility: {
            kind: 'terminal_reveal',
            recipients: ['gm', 'ui_human'],
            revealOnPhases: ['GAME_OVER'],
          },
        })
        return {
          ok: true,
          nextState: {
            ...state,
            phase: 'GAME_OVER',
            missionCards: nextCards,
            blueWins: nextBlueWins,
            redWins: nextRedWins,
            roundHistory: nextRoundHistory,
            winner: 'red',
            winReason: 'red_three_missions',
          },
          nextPhase: 'GAME_OVER',
          stepAdvanced: true,
          events: [
            {
              type: 'sealed_mission_card',
              phase: 'MISSION_EXECUTION',
              stepSeq: key.stepSeq,
              actorId: voter,
              payload: { card: act.card },
              visibility: { kind: 'sealed_ballot', batchId, voterId: voter, revealMode: 'aggregate_only' },
            },
          ],
          sealedBallotSubmission: {
            batchId,
            voterId: voter,
            choice: act.card,
            revealMode: 'aggregate_only',
            requiredVoters: [...state.proposedTeam],
            isComplete: true,
            aggregateCounts: { success: successCount, fail: failCount },
            revealEvents,
          },
        }
      }

      if (nextBlueWins >= WINS_TO_END) {
        return {
          ok: true,
          nextState: {
            ...state,
            phase: 'ASSASSINATION',
            assassinationSubStep: 'minion_advice',
            missionCards: nextCards,
            blueWins: nextBlueWins,
            redWins: nextRedWins,
            roundHistory: nextRoundHistory,
          },
          nextPhase: 'ASSASSINATION',
          stepAdvanced: true,
          events: [
            {
              type: 'sealed_mission_card',
              phase: 'MISSION_EXECUTION',
              stepSeq: key.stepSeq,
              actorId: voter,
              payload: { card: act.card },
              visibility: { kind: 'sealed_ballot', batchId, voterId: voter, revealMode: 'aggregate_only' },
            },
          ],
          sealedBallotSubmission: {
            batchId,
            voterId: voter,
            choice: act.card,
            revealMode: 'aggregate_only',
            requiredVoters: [...state.proposedTeam],
            isComplete: true,
            aggregateCounts: { success: successCount, fail: failCount },
            revealEvents,
          },
        }
      }

      // Leader rotation case 2: MISSION_EXECUTION completed and neither ASSASSINATION nor GAME_OVER
      // design: avalon#inv.leader-rotation
      const nextLeaderIndex = (state.leaderIndex + 1) % AVALON_SEATS.length
      return {
        ok: true,
        nextState: {
          ...state,
          phase: 'TEAM_PROPOSAL',
          questRound: state.questRound + 1,
          rejectStreak: 0,
          leaderIndex: nextLeaderIndex,
          proposedTeam: [],
          teamVotes: {},
          missionCards: {},
          voteBatchSeq: state.voteBatchSeq + 1,
          blueWins: nextBlueWins,
          redWins: nextRedWins,
          roundHistory: nextRoundHistory,
        },
        nextPhase: 'TEAM_PROPOSAL',
        stepAdvanced: true,
        events: [
          {
            type: 'sealed_mission_card',
            phase: 'MISSION_EXECUTION',
            stepSeq: key.stepSeq,
            actorId: voter,
            payload: { card: act.card },
            visibility: { kind: 'sealed_ballot', batchId, voterId: voter, revealMode: 'aggregate_only' },
          },
        ],
        sealedBallotSubmission: {
          batchId,
          voterId: voter,
          choice: act.card,
          revealMode: 'aggregate_only',
          requiredVoters: [...state.proposedTeam],
          isComplete: true,
          aggregateCounts: { success: successCount, fail: failCount },
          revealEvents,
        },
      }
    }

    // 6. ASSASSINATION (minion_advice -> assassin_strike -> GAME_OVER)
    // design: avalon#vr.e7-assassin-target
    if (state.phase === 'ASSASSINATION') {
      if (state.assassinationSubStep === 'minion_advice') {
        if (act.type !== 'speak_only') {
          return {
            ok: false,
            error: {
              code: 'ERR_INVALID_ACTION',
              message: '爪牙在刺杀阶段只能给出 1 次公开建议（speak_only）。',
              retryableForAi: true,
            },
          }
        }
        const speech = (submission.publicSpeech ?? '').trim()
        if (speech.length === 0) {
          return {
            ok: false,
            error: {
              code: 'ERR_INVALID_ACTION',
              message: '爪牙刺杀建议内容不能为空。',
              retryableForAi: true,
            },
          }
        }
        const minionSeat = submission.actorId as AvalonSeatId
        return {
          ok: true,
          nextState: {
            ...state,
            assassinationSubStep: 'assassin_strike',
            minionAdvice: { seatId: minionSeat, speech },
          },
          nextPhase: 'ASSASSINATION',
          stepAdvanced: true,
          events: [
            {
              type: 'minion_assassination_advice',
              phase: 'ASSASSINATION',
              stepSeq: key.stepSeq,
              actorId: minionSeat,
              payload: { publicSpeech: speech },
              visibility: { kind: 'public' },
            },
          ],
        }
      }

      if (act.type !== 'assassinate' || !isValidSeat(act.targetSeat)) {
        return {
          ok: false,
          error: {
            code: 'ERR_INVALID_TARGET',
            message: '刺杀目标必须是合法的蓝方座位。',
            retryableForAi: true,
          },
        }
      }

      if (factionOfRole(state.roles[act.targetSeat]) !== 'blue') {
        return {
          ok: false,
          error: {
            code: 'ERR_INVALID_TARGET',
            message: `座位 ${act.targetSeat} 属于红方阵营，不能作为刺杀目标。`,
            retryableForAi: true,
          },
        }
      }

      const assassinSeat = submission.actorId as AvalonSeatId
      const hitMerlin = state.roles[act.targetSeat] === 'merlin'
      const winner = hitMerlin ? 'red' : 'blue'
      const winReason = hitMerlin ? 'assassinated_merlin' : 'assassination_missed'

      return {
        ok: true,
        nextState: {
          ...state,
          phase: 'GAME_OVER',
          assassinationResult: {
            assassinSeat,
            targetSeat: act.targetSeat,
            hitMerlin,
          },
          winner,
          winReason,
        },
        nextPhase: 'GAME_OVER',
        stepAdvanced: true,
        events: [
          {
            type: 'assassination_resolved',
            phase: 'ASSASSINATION',
            stepSeq: key.stepSeq,
            actorId: assassinSeat,
            payload: {
              targetSeat: act.targetSeat,
              hitMerlin,
              winner,
              ...(submission.publicSpeech ? { publicSpeech: submission.publicSpeech } : {}),
            },
            visibility: { kind: 'public' },
          },
          {
            type: 'terminal_identity_reveal',
            phase: 'GAME_OVER',
            stepSeq: key.stepSeq + 1,
            actorId: 'engine',
            payload: {
              winner,
              winReason,
              roles: { ...state.roles },
              roundHistory: state.roundHistory,
            },
            visibility: {
              kind: 'terminal_reveal',
              recipients: ['gm', 'ui_human'],
              revealOnPhases: ['GAME_OVER'],
            },
          },
        ],
      }
    }

    return {
      ok: false,
      error: {
        code: 'ERR_MATCH_TERMINAL',
        message: '对局已结束。',
      },
    }
  }

  checkVictory(state: AvalonState): VictoryResult | null {
    if (state.phase !== 'GAME_OVER' || !state.winner) {
      return null
    }
    return {
      winner: state.winner,
      reason: state.winReason ?? 'game_over',
      outcome: 'completed',
      summary: {
        blueWins: state.blueWins,
        redWins: state.redWins,
        roundHistory: state.roundHistory,
        assassinationResult: state.assassinationResult,
      },
    }
  }

  buildPrompts(
    state: AvalonState,
    actorId: ActorId,
    scopedFeed: ScopedFeed,
    visibilitySlice: ModuleVisibilitySlice,
    retryError?: EngineError,
  ): PromptBundle {
    return buildAvalonPrompts(state.phase, actorId, scopedFeed, visibilitySlice, retryError)
  }

  // design: avalon#vr.e1-proposal
  // design: avalon#vr.e3-schema
  buildFallbackAction(
    state: AvalonState,
    _actorId: ActorId,
    seed: string,
    stepSeq: number,
  ): { action: AvalonAction; publicSpeech?: string } | null {
    switch (state.phase) {
      case 'SETUP':
        return {
          action: { type: 'speak_only' },
          publicSpeech: '欢迎来到 5 人阿瓦隆对局，第 1 轮开始，请 1 号队长提议 2 名出征队员。',
        }
      case 'TEAM_PROPOSAL': {
        const size = MISSION_TEAM_SIZES[state.questRound - 1] ?? 2
        const combos = generateTeamCombinations(size)
        const team = deterministicPick(combos, seed, stepSeq, 'avalon_proposal')
        return {
          action: { type: 'propose_team', team },
          publicSpeech: `我按当前轮次提议 ${team.join('、')} 出征。`,
        }
      }
      case 'DISCUSSION':
        return {
          action: { type: 'speak_only' },
          publicSpeech: '本轮我先保留意见，继续观察',
        }
      case 'TEAM_VOTE':
        return {
          action: { type: 'vote', vote: 'reject' },
        }
      case 'MISSION_EXECUTION':
        return {
          action: { type: 'mission', card: 'success' },
        }
      case 'ASSASSINATION':
      case 'GAME_OVER':
        return null
    }
  }
}

export function createAvalonGameModule(): AvalonGameModule {
  return new AvalonGameModule()
}
