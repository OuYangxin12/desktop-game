/**
 * Shared view contracts of the local Avalon web desktop (design `d.web-ui`,
 * `r.local-web-play`).
 *
 * Everything the browser receives is defined here. `privateThought` is
 * deliberately absent from every type: M1 never sends AI reasoning to the UI
 * (design `c.scope-mvp`, `inv.zero-leak`).
 *
 * @module @avalon/web/types
 */

// design: avalon#d.web-ui

/** Roles frozen for the 5-player MVP. */
export type AvalonRole = 'merlin' | 'loyal_servant' | 'assassin' | 'minion'

/** Camp of a role. */
export type AvalonTeam = 'blue' | 'red'

/** Phases the browser renders. `PAUSED_TECH_ERROR`/`ABORTED_TECH_ERROR` mirror the engine lifecycle. */
export type MatchPhase =
  | 'SETUP'
  | 'TEAM_PROPOSAL'
  | 'DISCUSSION'
  | 'TEAM_VOTE'
  | 'MISSION_EXECUTION'
  | 'ASSASSINATION'
  | 'GAME_OVER'
  | 'PAUSED_TECH_ERROR'
  | 'ABORTED_TECH_ERROR'

/** Lifecycle status shown in the header banner. */
export type MatchStatus =
  | 'AWAITING_HUMAN'
  | 'AI_THINKING'
  | 'PAUSED_TECH_ERROR'
  | 'ABORTED_TECH_ERROR'
  | 'COMPLETED'

/** One seat row in the table view. */
export interface SeatView {
  seatId: string
  displayName: string
  isHuman: boolean
  isLeader: boolean
  onMission: boolean
  /** Public team-vote choice once the ballot is revealed; null while sealed. */
  vote: 'approve' | 'reject' | null
  /** Public mission card only after the round is resolved; null otherwise. */
  missionCard: 'success' | 'fail' | null
}

/** Feed entry kinds are public; none of them carries AI private thought. */
export type FeedKind = 'gm' | 'speech' | 'system' | 'vote' | 'mission' | 'reveal'

/** One public feed entry. */
export interface FeedEntry {
  seq: number
  at: string
  kind: FeedKind
  /** Seat or `gm`; absent for engine notices. */
  actorId?: string
  text: string
}

/** The human player's own private vision card. */
export interface HumanPrivateView {
  seatId: string
  role: AvalonRole
  roleLabel: string
  team: AvalonTeam
  /** Merlin sees every red seat; red players see their teammate. */
  knownSeats: string[]
  /** Whether the human may submit a `fail` mission card in this phase. */
  canFailMission: boolean
  /** Assassin-only list of legal blue targets during ASSASSINATION. */
  assassinationTargets: string[]
  /** Minion-only: whether the one-time public suggestion is still available. */
  canAdvise: boolean
}

/** Ballot state of the current synchronous sealed vote. */
export interface BallotView {
  kind: 'team' | 'mission'
  open: boolean
  submittedByHuman: boolean
  /** Revealed choices by seat for TEAM_VOTE after everyone voted; null while sealed. */
  revealed: Record<string, 'approve' | 'reject'> | null
  /** MISSION_EXECUTION only publishes aggregate counts. */
  aggregate: { success: number; fail: number } | null
}

/** Terminal panel content. */
export interface TerminalView {
  winner: AvalonTeam | 'none'
  reason: string
  outcome: 'completed' | 'aborted_technical'
  /** Full role reveal at GAME_OVER. */
  roles: Record<string, AvalonRole>
  missionResults: Array<'success' | 'fail' | null>
}

/** Paused banner content for E9. */
export interface PausedView {
  reason: string
  resumesLeft: number
}

/** One complete UI snapshot; every API and SSE payload is this shape. */
export interface MatchView {
  matchId: string
  gameId: string
  status: MatchStatus
  phase: MatchPhase
  /** 1-based quest round, 5 rounds per match. */
  questRound: number
  rejectStreak: number
  /** Team size required in the current round. */
  requiredTeamSize: number
  missionResults: Array<'success' | 'fail' | null>
  leaderSeatId: string
  seats: SeatView[]
  feed: FeedEntry[]
  proposal: { team: string[] } | null
  ballot: BallotView | null
  human: HumanPrivateView
  paused?: PausedView
  terminal?: TerminalView
  updatedAt: string
}

// ---------------------------------------------------------------------------
// Engine-agnostic controller contracts (real GameEngine plugs in during 3B)
// ---------------------------------------------------------------------------

/** Input for starting a local solo match. */
export interface CreateMatchInput {
  /** Fixed human seat for reproducible tests; omitted means seeded random. */
  humanSeatId?: string
  /** Reproducible seed. */
  seed?: string
  /** Optional display name for the human seat. */
  displayName?: string
}

/** One human action as submitted by the browser. */
export interface HumanSubmission {
  /** Structural action payload, validated by the controller/engine. */
  action: Record<string, unknown>
  /** Public speech for the discussion phase. */
  publicSpeech?: string
  /** Stable client key so retries never double-apply (design E8). */
  idempotencyKey: string
}

/** Outcome of one action submission. */
export type ActionOutcome =
  | { ok: true; duplicate: boolean; view: MatchView }
  | { ok: false; error: { code: string; message: string } }

/** Controller abstraction the HTTP layer talks to. */
export interface GameController {
  /** Implementation label shown in diagnostics, e.g. `demo` or `engine-avalon`. */
  readonly kind: string
  createMatch(input: CreateMatchInput): Promise<MatchView>
  getMatch(matchId: string): MatchView | undefined
  submitAction(matchId: string, submission: HumanSubmission): Promise<ActionOutcome>
  /** Refresh/resume hook (design E8): returns the authoritative current view. */
  resume(matchId: string): Promise<MatchView | undefined>
  abort(matchId: string, reason?: string): Promise<MatchView | undefined>
  /** Demo-only E9 trigger; the real engine pauses itself. */
  simulateTechPause?(matchId: string): MatchView | undefined
  /** Close cached runtimes for paused matches so updated model settings apply on retry. */
  invalidatePausedRuntimes?(): Promise<void>
  /** Persist/restore hook used by the server across restarts. */
  listMatchIds(): string[]
  /** Subscribe to state changes for SSE delivery. */
  subscribe(matchId: string, listener: (view: MatchView) => void): () => void
  close(): Promise<void>
}

/**
 * Match storage abstraction (the `MatchService` seam): the demo controller
 * persists one JSON view per match, while the engine-backed controller will
 * wrap `GameEngine`'s own snapshot store behind the same shape.
 */
export interface MatchStore {
  save(view: MatchView): void
  load(matchId: string): MatchView | undefined
  list(): MatchView[]
}

/** Alias matching the architecture wording for the storage/aggregation seam. */
export type MatchService = MatchStore

// ---------------------------------------------------------------------------
// Model settings contracts
// ---------------------------------------------------------------------------

/** Credential state exposed to the browser: configured flag plus a masked hint only. */
export interface CredentialStatus {
  configured: boolean
  /** Masked hint such as `••••4f2a`; never the value. */
  hint: string | null
}

/** One profile as returned by GET /api/model-config. */
export interface ModelProfileView {
  id: string
  kind: 'deepseek-official' | 'openai-compatible'
  displayName: string
  baseUrl: string
  model: string
  apiKeyRef: string
  maxTokens: number | null
  timeoutMs: number | null
  contextWindow: number | null
  credential: CredentialStatus
}

/** Sanitized model configuration returned to the browser. */
export interface ModelConfigView {
  profiles: ModelProfileView[]
  defaultProfileId: string | null
  roleOverrides: Record<string, string>
  credentialRefs: string[]
  updatedAt: string | null
}

/** Validation issue shown in the settings page. */
export interface ConfigIssue {
  code: string
  message: string
  hint?: string
  details?: Record<string, unknown>
}

/** Result of POST /api/model-config/validate and of PUT warnings. */
export interface ConfigValidationResult {
  ok: boolean
  errors: ConfigIssue[]
  warnings: ConfigIssue[]
}
