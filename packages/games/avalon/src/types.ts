/**
 * Frozen 5-player Avalon game cartridge contracts and state definitions.
 * Strictly aligned with design.xml v0.7 (c.avalon-5p-rules, c.sync-secret-voting, E1-E9).
 */

import type { EngineLifecycleStatus, LegalActionSpec, ProjectedGameEvent } from '../../../engine/src/types.ts'

// design: avalon#c.avalon-5p-rules
export const AVALON_SEATS = ['seat-1', 'seat-2', 'seat-3', 'seat-4', 'seat-5'] as const
export type AvalonSeatId = (typeof AVALON_SEATS)[number]

export type AvalonRole = 'merlin' | 'loyal_servant' | 'assassin' | 'minion'
export type AvalonFaction = 'blue' | 'red'

export const MISSION_TEAM_SIZES = [2, 3, 2, 3, 3] as const
export const MAX_REJECT_STREAK = 5
export const WINS_TO_END = 3
export const PUBLIC_SPEECH_SOFT_LIMIT = 180
export const PUBLIC_SPEECH_HARD_LIMIT = 300

export type AvalonPhase =
  | 'SETUP'
  | 'TEAM_PROPOSAL'
  | 'DISCUSSION'
  | 'TEAM_VOTE'
  | 'MISSION_EXECUTION'
  | 'ASSASSINATION'
  | 'GAME_OVER'

export type AssassinationSubStep = 'minion_advice' | 'assassin_strike'

export interface AvalonRoundRecord {
  round: number
  teamSize: number
  team: AvalonSeatId[]
  successCount: number
  failCount: number
  winner: AvalonFaction
}

export interface AvalonVoteHistoryRecord {
  round: number
  proposalAttempt: number
  leaderSeat: AvalonSeatId
  team: AvalonSeatId[]
  votes: Record<AvalonSeatId, 'approve' | 'reject'>
  approveCount: number
  rejectCount: number
  passed: boolean
}

export interface AvalonState {
  phase: AvalonPhase
  questRound: number
  rejectStreak: number
  /** Index into AVALON_SEATS (0..4); initial leader fixed at 0 ('seat-1') */
  leaderIndex: number
  roles: Record<AvalonSeatId, AvalonRole>
  humanSeatId: AvalonSeatId
  seatNames: Record<AvalonSeatId, string>
  proposedTeam: AvalonSeatId[]
  discussionOrder: AvalonSeatId[]
  discussionCursor: number
  voteBatchSeq: number
  teamVotes: Partial<Record<AvalonSeatId, 'approve' | 'reject'>>
  missionCards: Partial<Record<AvalonSeatId, 'success' | 'fail'>>
  blueWins: number
  redWins: number
  roundHistory: AvalonRoundRecord[]
  voteHistory: AvalonVoteHistoryRecord[]
  assassinationSubStep?: AssassinationSubStep
  minionAdvice?: {
    seatId: AvalonSeatId
    speech: string
  }
  assassinationResult?: {
    assassinSeat: AvalonSeatId
    targetSeat: AvalonSeatId
    hitMerlin: boolean
  }
  winner?: AvalonFaction
  winReason?: string
}

// Canonical structured action payloads aligned with @avalon/agent-runtime
export interface ProposeTeamAction {
  type: 'propose_team'
  team: AvalonSeatId[]
}

export interface VoteAction {
  type: 'vote'
  vote: 'approve' | 'reject'
}

export interface MissionAction {
  type: 'mission'
  card: 'success' | 'fail'
}

export interface AssassinateAction {
  type: 'assassinate'
  targetSeat: AvalonSeatId
}

export interface SpeakOnlyAction {
  type: 'speak_only'
}

export type AvalonAction =
  | ProposeTeamAction
  | VoteAction
  | MissionAction
  | AssassinateAction
  | SpeakOnlyAction

export interface AvalonPersonaProfile {
  seatId: AvalonSeatId
  displayName: string
  archetype: string
  stylePrompt: string
}

export interface AvalonUiSeatSummary {
  seatId: AvalonSeatId
  displayName: string
  isHuman: boolean
  isLeader: boolean
  onProposedTeam: boolean
  hasSubmittedVote: boolean
  hasSubmittedMissionCard: boolean
  lastVote?: 'approve' | 'reject'
}

// design: avalon#c.scope-mvp
export interface AvalonUiView {
  matchId: string
  lifecycleStatus: EngineLifecycleStatus
  phase: AvalonPhase
  stepSeq: number
  questRound: number
  rejectStreak: number
  maxRejectStreak: number
  missionTeamSizes: readonly number[]
  currentMissionSize: number
  leaderSeat: AvalonSeatId
  proposedTeam: AvalonSeatId[]
  blueWins: number
  redWins: number
  seats: AvalonUiSeatSummary[]
  humanPlayer: {
    seatId: AvalonSeatId
    role: AvalonRole
    faction: AvalonFaction
    visionSummary: string
    visibleRedSeats?: AvalonSeatId[]
    teammateSeats?: AvalonSeatId[]
    allowedMissionCards: Array<'success' | 'fail'>
    legalAssassinationTargets?: AvalonSeatId[]
  }
  legalActions: LegalActionSpec
  roundHistory: AvalonRoundRecord[]
  voteHistory: AvalonVoteHistoryRecord[]
  publicTimeline: ProjectedGameEvent[]
  assassination?: {
    subStep?: AssassinationSubStep
    minionAdvice?: { seatId: AvalonSeatId; speech: string }
    targetSeat?: AvalonSeatId
    hitMerlin?: boolean
  }
  pausedTechError?: {
    suspendedPhase: string
    suspendedStepSeq: number
    failedActorId: string
    techResumeCount: number
    maxTechResumes: number
    canRetry: boolean
    reason: string
  }
  gameOver?: {
    outcome: 'completed' | 'aborted_technical'
    winner: AvalonFaction | 'none'
    reason: string
    revealedRoles?: Record<AvalonSeatId, AvalonRole>
  }
}

export function factionOfRole(role: AvalonRole): AvalonFaction {
  return role === 'merlin' || role === 'loyal_servant' ? 'blue' : 'red'
}
