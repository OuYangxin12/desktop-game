/**
 * Core contracts for the generic deterministic tabletop game engine.
 * Zero game-specific hardcoding; game cartridges plug in via GameModule.
 */

// design: avalon#d.cartridge-decoupling
export type SeatId = string
export type ActorId = SeatId | 'gm'
export type RecipientId = ActorId | 'ui_human'

export type EngineErrorCode =
  | 'ERR_BALLOT_SEALED'
  | 'ERR_DUPLICATE_SUBMISSION'
  | 'ERR_GOOD_CANNOT_FAIL'
  | 'ERR_INVALID_ACTION'
  | 'ERR_INVALID_SCHEMA'
  | 'ERR_NOT_EXPECTED_ACTOR'
  | 'ERR_MATCH_NOT_FOUND'
  | 'ERR_MATCH_TERMINAL'
  | 'ERR_MATCH_PAUSED'
  | 'ERR_NOT_PAUSED'
  | 'ERR_TECH_RESUME_EXHAUSTED'
  | 'ERR_TURN_IN_FLIGHT'
  | 'ERR_AGENT_TIMEOUT'
  | 'ERR_AGENT_REQUEST_FAILED'

export interface EngineError {
  code: EngineErrorCode | string
  message: string
  retryableForAi?: boolean
  details?: Record<string, unknown>
}

// design: avalon#i.visibility-filter
export type EventVisibility =
  | { kind: 'public' }
  | { kind: 'seats'; seatIds: SeatId[] }
  | { kind: 'roles'; roles: string[] }
  | {
      kind: 'sealed_ballot'
      batchId: string
      voterId: SeatId
      revealMode: 'full' | 'aggregate_only'
    }
  | {
      kind: 'terminal_reveal'
      recipients: RecipientId[]
      revealOnPhases: string[]
    }
  | { kind: 'internal_audit' }

export interface NewGameEvent {
  type: string
  phase: string
  stepSeq: number
  actorId?: ActorId | 'engine'
  payload: Record<string, unknown>
  visibility?: EventVisibility
}

export interface GameEvent extends NewGameEvent {
  seq: number
  timestamp: string
}

export interface ProjectedGameEvent {
  seq: number
  timestamp: string
  type: string
  phase: string
  stepSeq: number
  actorId?: ActorId | 'engine'
  payload: Record<string, unknown>
}

export interface ScopedFeed {
  recipientId: RecipientId
  phase: string
  frozenAtSeq: number
  events: ProjectedGameEvent[]
}

export interface RoleVisibilityMatrix {
  /** Role assigned to each seat, e.g. { 'seat-1': 'role_a' } */
  seatRoles: Record<SeatId, string>
  /** Seat occupied by the local human player, if any */
  humanSeatId?: SeatId
  /** Terminal phases where terminal_reveal events unlock and GM blindness lifts */
  terminalPhases: string[]
  /** Optional explicit flag; M1 strictly forbids privateThought in ui_human */
  allowPrivateThoughtToHumanUi?: false
}

export interface SealedBallotRecord {
  batchId: string
  phase: string
  stepSeq: number
  revealMode: 'full' | 'aggregate_only'
  requiredVoters: SeatId[]
  submissions: Record<SeatId, unknown>
  revealed: boolean
  revealedAtSeq?: number
  aggregateCounts?: Record<string, number>
}

// design: avalon#i.agent-action
export interface AgentTurnEnvelope<TAction = Record<string, unknown>> {
  privateThought: string
  publicSpeech?: string
  action: TAction
}

export interface AgentTurnRequest {
  matchId: string
  sessionId: string
  actorId: ActorId
  phase: string
  stepSeq: number
  attempt: number
  systemPrompt?: string
  userPrompt: string
  scopedFeed: ScopedFeed
  visibilitySlice: unknown
  timeoutMs?: number
}

export interface AgentTokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
}

export interface AgentTurnResult {
  rawText: string
  envelope?: AgentTurnEnvelope
  durationMs: number
  usage?: AgentTokenUsage
  modelInfo?: { provider?: string; model?: string }
}

export interface AgentTurnDriver {
  runTurn(request: AgentTurnRequest, signal?: AbortSignal): Promise<AgentTurnResult>
}

export interface ParticipantConfig {
  seatId: SeatId
  kind: 'human' | 'ai'
  displayName?: string
}

export interface MatchConfig {
  matchId: string
  seed: string
  participants: ParticipantConfig[]
  humanSeatId?: SeatId
  options?: Record<string, unknown>
}

export interface IdempotencyKey {
  matchId: string
  phase: string
  stepSeq: number
  seatId: ActorId
  clientRequestId?: string
}

export type RetryExhaustedPolicy = 'fallback' | 'pause_tech_error'

export interface LegalActionSpec {
  phase: string
  mode: 'sequential' | 'simultaneous_sealed' | 'auto' | 'terminal'
  expectedActors: ActorId[]
  retryExhaustedPolicy?: RetryExhaustedPolicy
  maxInvalidActionRetries?: number
  ballotBox?: {
    batchId: string
    revealMode: 'full' | 'aggregate_only'
    requiredVoters: SeatId[]
  }
  metadata?: Record<string, unknown>
}

export interface ModuleSetupResult<TState> {
  state: TState
  phase: string
  roleMatrix: RoleVisibilityMatrix
  initialEvents: NewGameEvent[]
}

export interface ModuleVisibilitySlice {
  actorId: ActorId
  phase: string
  publicSummary: Record<string, unknown>
  privateInfo?: Record<string, unknown>
}

export interface VictoryResult {
  winner: string
  reason: string
  outcome: 'completed' | 'aborted_technical'
  summary?: Record<string, unknown>
}

export interface PromptBundle {
  systemPrompt?: string
  userPrompt: string
}

export interface SubmittedAction<TAction = Record<string, unknown>> {
  actorId: ActorId
  action: TAction
  publicSpeech?: string
  isFallback?: boolean
}

export type ApplyActionResult<TState> =
  | {
      ok: true
      nextState: TState
      nextPhase: string
      stepAdvanced: boolean
      events: NewGameEvent[]
      sealedBallotSubmission?: {
        batchId: string
        voterId: SeatId
        choice: unknown
        revealMode: 'full' | 'aggregate_only'
        requiredVoters: SeatId[]
        isComplete: boolean
        revealEvents?: NewGameEvent[]
        aggregateCounts?: Record<string, number>
      }
      roleMatrixUpdate?: Partial<RoleVisibilityMatrix>
    }
  | {
      ok: false
      error: EngineError
    }

// design: avalon#i.game-module
export interface GameModule<TState = unknown, TAction = Record<string, unknown>> {
  readonly id: string
  setup(config: MatchConfig): ModuleSetupResult<TState>
  getVisibility(state: TState, recipientId: ActorId): ModuleVisibilitySlice
  getLegalActions(state: TState, actorId?: ActorId): LegalActionSpec
  applyAction(
    state: TState,
    action: SubmittedAction<TAction>,
    idempotencyKey: IdempotencyKey,
  ): ApplyActionResult<TState>
  checkVictory(state: TState): VictoryResult | null
  buildPrompts(
    state: TState,
    actorId: ActorId,
    scopedFeed: ScopedFeed,
    visibilitySlice: ModuleVisibilitySlice,
    retryError?: EngineError,
  ): PromptBundle
  /** Optional cartridge hook for deterministic fallback when AI exhausts retries */
  buildFallbackAction?(
    state: TState,
    actorId: ActorId,
    seed: string,
    stepSeq: number,
    reason: 'schema' | 'timeout' | 'illegal_action',
  ): { action: TAction; publicSpeech?: string } | null
}

// design: avalon#r.observability
export interface AuditEntry {
  seq: number
  timestamp: string
  matchId: string
  kind:
    | 'match_created'
    | 'state_transition'
    | 'agent_turn'
    | 'human_turn'
    | 'validation_rejected'
    | 'fallback_applied'
    | 'agent_timeout_fallback'
    | 'tech_paused'
    | 'tech_resumed'
    | 'tech_aborted'
    | 'ballot_sealed_read_denied'
    | 'duplicate_submission_denied'
  phase: string
  nextPhase?: string
  stepSeq: number
  actorId?: ActorId | 'engine'
  durationMs?: number
  usage?: AgentTokenUsage
  inputSnapshot?: ScopedFeed
  publicOutput?: Record<string, unknown>
  privateThought?: string
  error?: EngineError
  fallbackCounts: {
    windowTable: number
    windowBySeat: Record<SeatId, number>
    auditTotal: number
    techResumeCount: number
  }
}

export type EngineLifecycleStatus = 'ACTIVE' | 'PAUSED_TECH_ERROR' | 'ABORTED_TECH_ERROR' | 'COMPLETED'

export interface PersistedMatchSnapshot<TState = unknown> {
  matchId: string
  moduleId: string
  seed: string
  participants: ParticipantConfig[]
  lifecycleStatus: EngineLifecycleStatus
  phase: string
  stepSeq: number
  lastCommittedSeq: number
  state: TState
  roleMatrix: RoleVisibilityMatrix
  committedKeys: string[]
  sealedBallots: Record<string, SealedBallotRecord>
  frozenFeedSeqByBatch: Record<string, number>
  windowFallbackTable: number
  windowFallbackBySeat: Record<SeatId, number>
  auditFallbackTotal: number
  techResumeCount: number
  pausedContext?: {
    suspendedPhase: string
    suspendedStepSeq: number
    failedActorId: ActorId
    lastCommittedSeq: number
    triggerReason: string
  }
  victory: VictoryResult | null
  updatedAt: string
}

export interface EngineOptions {
  dataDir: string
  publicSpeechMaxChars?: number
  defaultAgentTimeoutMs?: number
  maxSchemaRetries?: number
  maxTimeoutRetries?: number
  maxIllegalActionRetries?: number
  retryBackoffMs?: number
  secretValuesToRedact?: string[]
  maxTechResumes?: number
  seatWindowFallbackLimit?: number
  tableWindowFallbackLimit?: number
}
