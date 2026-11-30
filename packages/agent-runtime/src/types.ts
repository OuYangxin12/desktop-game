/**
 * Public contracts of the DSH agent runtime layer (wp.1-model-config).
 *
 * These interfaces intentionally mirror `.dsh/design/avalon/generated/design.md`
 * §3.2 (3) `AgentTurnEnvelope` and (4) `ModelRoutingConfig` so the engine layer
 * can consume them unchanged once the workspace wiring lands. The engine owns
 * legality/victory adjudication; this package only owns model profiles,
 * per-role routing, credentials, transport isolation and turn metering.
 *
 * @module @avalon/agent-runtime/types
 */

// design: avalon#i.model-profile

/** Seat identifiers of the frozen 5-player Avalon setup. */
export type SeatId = 'seat-1' | 'seat-2' | 'seat-3' | 'seat-4' | 'seat-5'

/** Every recipient that can own a model-backed agent: the GM and the five seats. */
export type SeatOrGm = 'gm' | SeatId

/** Roles the runtime can bind, in canonical order. */
export const SEAT_OR_GM: readonly SeatOrGm[] = ['gm', 'seat-1', 'seat-2', 'seat-3', 'seat-4', 'seat-5']

/**
 * Wire protocol family of one model profile.
 * - `deepseek-official`: Anthropic Messages protocol via `llm-deepseek-api-key`.
 * - `openai-compatible`: OpenAI Chat Completions via the `llm-pi-ai` gateway.
 */
export type ModelProviderKind = 'deepseek-official' | 'openai-compatible'

/** One user-configured model profile. Never holds the secret itself, only its reference. */
export interface ModelProfile {
  /** Stable identifier used by `defaultProfileId` and `roleOverrides`. */
  id: string
  /** Protocol family, deciding which DSH adapter serves this profile. */
  kind: ModelProviderKind
  /** Optional label for the settings UI. */
  displayName?: string
  /** Provider endpoint. Must be http(s) and must not embed userinfo credentials. */
  baseUrl: string
  /** Provider model id, passed through verbatim as `body.model`. */
  model: string
  /** Name of the credential reference resolved through the protected store or the env allowlist. */
  apiKeyRef: string
  /** Optional per-request output cap for this profile. */
  maxTokens?: number
  /** Optional per-turn timeout for this profile (overridable per call). */
  timeoutMs?: number
  /** Optional context window advertised to the gateway. */
  contextWindow?: number
  /** Optional static HTTP headers forwarded to `openai-compatible` providers (no secrets). */
  headers?: Record<string, string>
}

/** User-facing model configuration contract (`ModelRoutingConfig` in the design). */
export interface ModelRoutingConfig {
  /** At least one profile; at most one may be `deepseek-official` per DSH process. */
  profiles: ModelProfile[]
  /** Profile applied to every role without an override. */
  defaultProfileId: string
  /** Optional per-role profile override, e.g. `{ gm: 'deepseek-pro', 'seat-1': 'local-qwen' }`. */
  roleOverrides?: Partial<Record<SeatOrGm, string>>
  /** Run the reachability probe during preflight; defaults to false so offline tests stay fast. */
  connectivityCheck?: boolean
}

/** Structured action payloads of `AgentTurnEnvelope.action` (design §3.2 (3)). */
export interface ProposalAction {
  type: 'propose_team'
  team: SeatId[]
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
  targetSeat: SeatId
}

export interface SpeakOnlyAction {
  type: 'speak_only'
}

export type StructuredAction =
  | ProposalAction
  | VoteAction
  | MissionAction
  | AssassinateAction
  | SpeakOnlyAction

export type ActionType = StructuredAction['type']

/** Every action type the envelope validator accepts. */
export const ACTION_TYPES: readonly ActionType[] = [
  'propose_team',
  'vote',
  'mission',
  'assassinate',
  'speak_only',
]

/** Schema-validated AI turn output; `privateThought` must never reach another participant or the UI. */
export interface AgentTurnEnvelope {
  privateThought: string
  publicSpeech?: string
  action: StructuredAction
}

/** One role bound to a DSH session and a system prompt. */
export interface AgentRoleBinding {
  role: SeatOrGm
  /** System prompt injected for this session only. */
  systemPrompt: string
  /** DSH session id; defaults to the role name so persistence is stable across restarts. */
  sessionId?: string
}

/** Resolved route of one role at start time. */
export interface RoleRoute {
  role: SeatOrGm
  sessionId: string
  profileId: string
  providerRoute: string
  model: string
  maxTokens?: number
  timeoutMs?: number
  apiKeyRef: string
}

/** Token and latency accounting for one turn. */
export interface AgentTurnMetrics {
  role: SeatOrGm
  sessionId: string
  profileId: string
  providerRoute: string
  model: string
  attempt: number
  attempts: number
  latencyMs: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  finishReason: string | null
  timedOut: boolean
}

/** Successful turn: model text, optional validated envelope and meeting metrics. */
export interface AgentTurnResult {
  role: SeatOrGm
  sessionId: string
  profileId: string
  /** Raw assistant text as returned by the model, already redacted. */
  rawText: string
  /** Present when schema validation ran and passed (strict mode always validates). */
  envelope?: AgentTurnEnvelope
  /** Set in raw mode when the text failed schema validation; the engine owns E3 handling. */
  validationError?: string
  metrics: AgentTurnMetrics
  /** Non-fatal diagnostics, e.g. retries consumed before success. */
  warnings: string[]
}

/** Per-role aggregate used by the audit/log pipeline. */
export interface RoleTurnAggregate {
  role: SeatOrGm
  turns: number
  failures: number
  timeouts: number
  validationErrors: number
  retries: number
  inputTokens: number
  outputTokens: number
  totalLatencyMs: number
}

/** Options accepted by `runTurn`. */
export interface RunTurnOptions {
  /** External cancellation, e.g. the engine's per-turn watchdog. */
  signal?: AbortSignal
  /**
   * Validate the `AgentTurnEnvelope` shape; defaults to true. The engine adapter
   * disables it and parses `rawText` itself so E3 schema retries stay in one place.
   */
  validateEnvelope?: boolean
  /** Override the profile/global timeout for this call. */
  timeoutMs?: number
  /** Total attempts including the first one (design E3/E5 allow 1 initial + 2 retries). */
  maxAttempts?: number
  /** Delay between attempts, multiplied by the attempt index. */
  retryDelayMs?: number
  /** Reject envelopes whose action type is outside this set. */
  expectedActionTypes?: readonly ActionType[]
  /** Caller correlation id echoed into audit records. */
  stepLabel?: string
}

/** Credential lookup inputs. Only explicitly named sources are ever read. */
export interface CredentialSourceOptions {
  /** Protected local store (JSON, mode 0600). Values never leave the runtime except into the child env. */
  storePath?: string
  /** Host environment variable names explicitly allowed to carry credentials. */
  envAllowlist?: string[]
}

/** Credential binding passed to the DSH child process. */
export interface RuntimeOptions {
  /** Absolute path of the project-isolated DSH home. */
  dshHome: string
  /** Directory for generated patches, session config, isolated HOME and audit log. */
  stateDir?: string
  /** Workspace cwd recorded on SDK sessions. */
  cwd?: string
  /** Match identifier used in audit records. */
  matchId?: string
  /** Model profiles, routing and optional connectivity check. */
  routing: ModelRoutingConfig
  /** GM and AI seat bindings with their per-session system prompts. */
  roles: AgentRoleBinding[]
  /** Credential sources. Defaults to no credentials at all, which then fails preflight. */
  credentials?: CredentialSourceOptions
  /** Directory holding the Node 24.22.3 binaries; prepended to the child PATH. */
  nodeBinDir?: string
  /** Audit JSONL path; defaults to `<stateDir>/audit/runtime-audit.jsonl`. */
  auditLogPath?: string
  /** Bound on the SDK initialize handshake. */
  initializeTimeoutMs?: number
  /** Default per-turn timeout when neither the call nor the profile sets one. */
  defaultTurnTimeoutMs?: number
  /** Default total attempts per turn (1 + up to 2 retries, design E3/E5). */
  defaultMaxAttempts?: number
  /** Default retry backoff in milliseconds. */
  retryDelayMs?: number
  /** Additional explicitly allowlisted non-secret child environment entries. */
  extraEnv?: Record<string, string>
}
