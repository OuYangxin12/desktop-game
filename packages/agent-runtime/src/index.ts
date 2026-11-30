/**
 * Public surface of the DSH agent runtime layer (wp.1-model-config).
 *
 * @module @avalon/agent-runtime
 */

// design: avalon#c.model-config

export * from './types.ts'
export { AgentRuntimeError, AgentTurnError, errorCodeOf, type AgentRuntimeErrorCode } from './errors.ts'
export {
  normalizeProviderBaseUrl,
  validateModelRouting,
  profileById,
  adapterNameFor,
  type NormalizedProfile,
  type NormalizedRouting,
} from './config.ts'
export {
  CredentialResolver,
  isCredentialRef,
  readProtectedStore,
  writeProtectedStore,
  PROTECTED_STORE_DIR_MODE,
  PROTECTED_STORE_FILE_MODE,
} from './credentials.ts'
export {
  BASE_CHILD_ENV_KEYS,
  SESSION_CONFIG_ENV,
  buildChildEnv,
  expectedChildEnvKeys,
  unexpectedChildEnvKeys,
  type ChildEnvSpec,
} from './env.ts'
export { renderRuntimePatch, writeRuntimePatch } from './patch.ts'
export {
  SESSION_CONFIG_VERSION,
  buildSessionConfig,
  writeSessionConfig,
  type SessionConfigDocument,
  type SessionRoleConfig,
} from './session-config.ts'
export {
  PUBLIC_SPEECH_HARD_LIMIT,
  parseAgentTurnEnvelope,
  truncatePublicSpeech,
} from './envelope.ts'
export { extractTokenUsage, type TokenUsage } from './metrics.ts'
export { AuditLogger, type AuditRecord } from './audit.ts'
export { Redactor, REDACTED, redactSecrets } from './redact.ts'
export { delay, withTimeout, parseNodeVersion, compareVersions, isSupportedNodeVersion } from './util.ts'
export {
  DshAgentRuntime,
  type PreflightReport,
  type RuntimePaths,
} from './runtime.ts'
export {
  createAgentTurnDriver,
  type AgentTurnDriverOptions,
  type SystemPromptMode,
} from './driver.ts'
