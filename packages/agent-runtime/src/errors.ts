/**
 * Typed runtime failures. Every message and detail is built from names and
 * codes only: credential values are never interpolated, so an error object is
 * safe to log, serialize or show in the UI (design `inv.no-secret-log`).
 *
 * @module @avalon/agent-runtime/errors
 */

// design: avalon#inv.no-secret-log

/** Stable error codes consumed by the engine's E1-E9 handling and by tests. */
export type AgentRuntimeErrorCode =
  | 'ERR_MODEL_CONFIG_EMPTY'
  | 'ERR_MODEL_CONFIG_DUPLICATE_PROFILE'
  | 'ERR_MODEL_CONFIG_INVALID_FIELD'
  | 'ERR_MODEL_CONFIG_UNKNOWN_DEFAULT'
  | 'ERR_MODEL_CONFIG_UNKNOWN_PROFILE'
  | 'ERR_MODEL_CONFIG_UNKNOWN_ROLE'
  | 'ERR_MODEL_CONFIG_PROVIDER_ROUTE_CONFLICT'
  | 'ERR_MODEL_PROFILE_UNREACHABLE'
  | 'ERR_MODEL_CREDENTIAL_MISSING'
  | 'ERR_CREDENTIAL_STORE_INSECURE'
  | 'ERR_CREDENTIAL_STORE_INVALID'
  | 'ERR_RUNTIME_NODE_VERSION'
  | 'ERR_RUNTIME_NATIVE_MISSING'
  | 'ERR_RUNTIME_TSX_TSCONFIG'
  | 'ERR_RUNTIME_DSH_HOME_FORBIDDEN'
  | 'ERR_RUNTIME_NOT_STARTED'
  | 'ERR_RUNTIME_ALREADY_STARTED'
  | 'ERR_RUNTIME_SESSION_UNKNOWN'
  | 'ERR_AGENT_REQUEST_FAILED'
  | 'ERR_AGENT_ENVELOPE_INVALID'
  | 'ERR_AGENT_TIMEOUT'
  | 'ERR_AGENT_ABORTED'

/** Runtime error carrying a stable code, an actionable hint and structured details. */
export class AgentRuntimeError extends Error {
  readonly code: AgentRuntimeErrorCode
  readonly hint?: string
  readonly details: Record<string, unknown>

  constructor(
    code: AgentRuntimeErrorCode,
    message: string,
    options: { hint?: string; details?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'AgentRuntimeError'
    this.code = code
    this.hint = options.hint
    this.details = options.details ?? {}
  }

  /** JSON-safe projection: no stack, no cause chain, no credential values. */
  toJSON(): { name: string; code: string; message: string; hint?: string; details: Record<string, unknown> } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      ...(this.hint === undefined ? {} : { hint: this.hint }),
      details: this.details,
    }
  }
}

/** Turn failure after the bounded retry budget is exhausted (design E3/E5/E9 hand-off). */
export class AgentTurnError extends AgentRuntimeError {
  readonly attempts: number
  readonly lastCode: AgentRuntimeErrorCode
  readonly timedOut: boolean

  constructor(
    code: AgentRuntimeErrorCode,
    message: string,
    options: {
      attempts: number
      lastCode?: AgentRuntimeErrorCode
      timedOut?: boolean
      hint?: string
      details?: Record<string, unknown>
      cause?: unknown
    },
  ) {
    super(code, message, { hint: options.hint, details: options.details, cause: options.cause })
    this.name = 'AgentTurnError'
    this.attempts = options.attempts
    this.lastCode = options.lastCode ?? code
    this.timedOut = options.timedOut ?? false
  }

  override toJSON(): {
    name: string
    code: string
    message: string
    hint?: string
    details: Record<string, unknown>
    attempts: number
    lastCode: string
    timedOut: boolean
  } {
    return { ...super.toJSON(), attempts: this.attempts, lastCode: this.lastCode, timedOut: this.timedOut }
  }
}

/** Narrow unknown thrown values without leaking their payloads. */
export function errorCodeOf(error: unknown): AgentRuntimeErrorCode | undefined {
  return error instanceof AgentRuntimeError ? error.code : undefined
}
