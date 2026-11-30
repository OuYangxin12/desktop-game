/**
 * Model settings service for the local web desktop (design `c.model-config`,
 * `r.model-config`, `inv.no-secret-log`).
 *
 * The browser may edit profiles, the default profile and per-role overrides.
 * API keys are write-only: `PUT` accepts them and stores them in the 0600
 * protected credential file through the agent runtime's `CredentialResolver`;
 * every response carries only `{configured, hint}`.
 *
 * @module @avalon/web/model-config
 */

// design: avalon#r.model-config
// design: avalon#inv.no-secret-log

import { join } from 'node:path'
import {
  AgentRuntimeError,
  CredentialResolver,
  SEAT_OR_GM,
  isCredentialRef,
  normalizeProviderBaseUrl,
  validateModelRouting,
  type ModelProfile,
  type ModelRoutingConfig,
  type SeatOrGm,
} from '../../../packages/agent-runtime/src/index.ts'
import { fileMode, readJson, writeJsonAtomic } from './storage.ts'
import type {
  ConfigIssue,
  ConfigValidationResult,
  CredentialStatus,
  ModelConfigView,
  ModelProfileView,
} from './types.ts'

/** Version of the on-disk settings document. */
const CONFIG_VERSION = 1

/** Placeholder role bindings used only to validate the routing shape. */
const VALIDATION_ROLES = SEAT_OR_GM.map((role) => ({ role, systemPrompt: 'validation-only' }))

interface StoredModelConfig {
  version: number
  updatedAt: string
  profiles: ModelProfile[]
  defaultProfileId: string
  roleOverrides?: Partial<Record<SeatOrGm, string>>
}

/** Error carrying typed issues for the HTTP layer. */
export class ModelConfigError extends Error {
  readonly issues: ConfigIssue[]

  constructor(issues: ConfigIssue[], message = 'model configuration is invalid') {
    super(message)
    this.name = 'ModelConfigError'
    this.issues = issues
  }
}

function issueFromError(error: unknown): ConfigIssue {
  if (error instanceof AgentRuntimeError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.hint === undefined ? {} : { hint: error.hint }),
      details: error.details,
    }
  }
  return { code: 'ERR_MODEL_CONFIG_INVALID_FIELD', message: error instanceof Error ? error.message : String(error) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Mask a secret into a hint that cannot be replayed: bullets plus the last four characters. */
export function maskSecret(secret: string | undefined): string | null {
  if (secret === undefined || secret.length === 0) return null
  if (secret.length < 8) return '••••'
  return `••••${secret.slice(-4)}`
}

/** Read the incoming payload into a candidate configuration. */
function normalizeIncoming(input: unknown): {
  routing: ModelRoutingConfig
  credentials: Record<string, string>
} {
  if (!isRecord(input)) {
    throw new ModelConfigError([{ code: 'ERR_MODEL_CONFIG_INVALID_FIELD', message: 'request body must be a JSON object' }])
  }
  const profilesInput = input.profiles
  if (!Array.isArray(profilesInput)) {
    throw new ModelConfigError([{ code: 'ERR_MODEL_CONFIG_INVALID_FIELD', message: 'profiles must be an array' }])
  }
  const profiles: ModelProfile[] = []
  for (const [index, raw] of profilesInput.entries()) {
    if (!isRecord(raw)) {
      throw new ModelConfigError([{
        code: 'ERR_MODEL_CONFIG_INVALID_FIELD',
        message: `profiles[${index}] must be an object`,
        details: { index, field: 'profiles' },
      }])
    }
    const kind = raw.kind as ModelProfile['kind']
    profiles.push({
      id: String(raw.id ?? ''),
      kind,
      ...(raw.displayName === undefined ? {} : { displayName: String(raw.displayName) }),
      baseUrl: normalizeProviderBaseUrl(kind, String(raw.baseUrl ?? '')),
      model: String(raw.model ?? ''),
      apiKeyRef: String(raw.apiKeyRef ?? ''),
      ...(raw.maxTokens === undefined || raw.maxTokens === null ? {} : { maxTokens: Number(raw.maxTokens) }),
      ...(raw.timeoutMs === undefined || raw.timeoutMs === null ? {} : { timeoutMs: Number(raw.timeoutMs) }),
      ...(raw.contextWindow === undefined || raw.contextWindow === null
        ? {}
        : { contextWindow: Number(raw.contextWindow) }),
      ...(raw.headers === undefined ? {} : { headers: raw.headers as Record<string, string> }),
    })
  }

  const roleOverridesInput = input.roleOverrides
  const roleOverrides: Partial<Record<SeatOrGm, string>> = {}
  if (roleOverridesInput !== undefined) {
    if (!isRecord(roleOverridesInput)) {
      throw new ModelConfigError([{ code: 'ERR_MODEL_CONFIG_INVALID_FIELD', message: 'roleOverrides must be an object' }])
    }
    for (const [role, profileId] of Object.entries(roleOverridesInput)) {
      if (profileId === undefined || profileId === null || profileId === '') continue
      roleOverrides[role as SeatOrGm] = String(profileId)
    }
  }

  const credentials: Record<string, string> = {}
  const credentialsInput = input.credentials
  if (credentialsInput !== undefined) {
    if (!isRecord(credentialsInput)) {
      throw new ModelConfigError([{ code: 'ERR_MODEL_CONFIG_INVALID_FIELD', message: 'credentials must be an object' }])
    }
    for (const [ref, value] of Object.entries(credentialsInput)) {
      if (typeof value !== 'string') continue
      const cleaned = value.trim().replace(/^bearer\s+/i, '').trim()
      if (cleaned.length === 0) continue
      if (!isCredentialRef(ref)) {
        throw new ModelConfigError([{
          code: 'ERR_CREDENTIAL_STORE_INVALID',
          message: `credential reference "${ref}" must be a POSIX identifier`,
          details: { ref },
        }])
      }
      credentials[ref] = cleaned
    }
  }

  return {
    routing: {
      profiles,
      defaultProfileId: String(input.defaultProfileId ?? ''),
      ...(Object.keys(roleOverrides).length === 0 ? {} : { roleOverrides }),
    },
    credentials,
  }
}

/** Model settings storage, validation and credential management. */
export class ModelConfigService {
  private readonly configPath: string
  private readonly credentialPath: string
  private readonly resolver: CredentialResolver
  private stored: StoredModelConfig | undefined

  constructor(options: { dataDir: string }) {
    this.configPath = join(options.dataDir, 'model-config.json')
    this.credentialPath = join(options.dataDir, 'credentials.json')
    this.resolver = new CredentialResolver({ storePath: this.credentialPath, envAllowlist: [] })
  }

  /** Load settings and the protected credential store from disk. */
  load(): void {
    this.resolver.load()
    this.stored = readJson<StoredModelConfig>(this.configPath)
  }

  /** Absolute path of the protected credential store (diagnostics only). */
  get credentialsPath(): string {
    return this.credentialPath
  }

  /** Absolute path of the settings file. */
  get settingsPath(): string {
    return this.configPath
  }

  /** Current settings, if any. */
  get current(): StoredModelConfig | undefined {
    return this.stored
  }

  /** Validate a candidate (or the stored configuration) without persisting. */
  validate(candidate?: unknown): ConfigValidationResult {
    const errors: ConfigIssue[] = []
    let routing: ModelRoutingConfig | undefined
    if (candidate === undefined) {
      routing = this.stored === undefined ? undefined : {
        profiles: this.stored.profiles,
        defaultProfileId: this.stored.defaultProfileId,
        ...(this.stored.roleOverrides === undefined ? {} : { roleOverrides: this.stored.roleOverrides }),
      }
      if (routing === undefined) {
        return {
          ok: false,
          errors: [{ code: 'ERR_MODEL_CONFIG_EMPTY', message: 'no model configuration saved yet' }],
          warnings: [],
        }
      }
    } else {
      try {
        routing = normalizeIncoming(candidate).routing
      } catch (error) {
        if (error instanceof ModelConfigError) return { ok: false, errors: error.issues, warnings: [] }
        return { ok: false, errors: [issueFromError(error)], warnings: [] }
      }
    }

    try {
      validateModelRouting(routing, VALIDATION_ROLES)
    } catch (error) {
      errors.push(issueFromError(error))
    }

    const warnings = this.credentialWarnings(routing)
    return { ok: errors.length === 0 && warnings.length === 0, errors, warnings }
  }

  /** Apply credentials and persist a candidate configuration. */
  update(input: unknown): { config: ModelConfigView; validation: ConfigValidationResult } {
    const { routing, credentials } = normalizeIncoming(input)
    try {
      validateModelRouting(routing, VALIDATION_ROLES)
    } catch (error) {
      throw new ModelConfigError([issueFromError(error)])
    }

    for (const [ref, secret] of Object.entries(credentials)) {
      this.resolver.save(ref, secret)
    }

    const stored: StoredModelConfig = {
      version: CONFIG_VERSION,
      updatedAt: new Date().toISOString(),
      profiles: routing.profiles,
      defaultProfileId: routing.defaultProfileId,
      ...(routing.roleOverrides === undefined ? {} : { roleOverrides: routing.roleOverrides }),
    }
    writeJsonAtomic(this.configPath, stored)
    this.stored = stored

    const validation = this.validate()
    return { config: this.sanitizedView(), validation }
  }

  /** Sanitized snapshot for GET /api/model-config. */
  sanitizedView(): ModelConfigView {
    const stored = this.stored
    if (stored === undefined) {
      return {
        profiles: [],
        defaultProfileId: null,
        roleOverrides: {},
        credentialRefs: [],
        updatedAt: null,
      }
    }
    const profiles: ModelProfileView[] = stored.profiles.map((profile) => ({
      id: profile.id,
      kind: profile.kind,
      displayName: profile.displayName ?? profile.id,
      baseUrl: profile.baseUrl,
      model: profile.model,
      apiKeyRef: profile.apiKeyRef,
      maxTokens: profile.maxTokens ?? null,
      timeoutMs: profile.timeoutMs ?? null,
      contextWindow: profile.contextWindow ?? null,
      credential: this.credentialStatus(profile.apiKeyRef),
    }))
    return {
      profiles,
      defaultProfileId: stored.defaultProfileId,
      roleOverrides: { ...(stored.roleOverrides ?? {}) },
      credentialRefs: [...new Set(stored.profiles.map((profile) => profile.apiKeyRef))],
      updatedAt: stored.updatedAt,
    }
  }

  /** Credential state of one reference; never the value. */
  credentialStatus(ref: string): CredentialStatus {
    const secret = this.resolver.resolve(ref)
    return { configured: secret !== undefined, hint: maskSecret(secret) }
  }

  /** File mode of the credential store, for isolation checks. */
  credentialFileMode(): string | null {
    try {
      return fileMode(this.credentialPath)
    } catch {
      return null
    }
  }

  /**
   * Routing config ready for a match: validated and with every credential
   * resolvable. Throws `ModelConfigError` when the match must not start.
   */
  routingForMatch(): ModelRoutingConfig {
    const stored = this.stored
    if (stored === undefined) {
      throw new ModelConfigError([{ code: 'ERR_MODEL_CONFIG_EMPTY', message: 'configure a model before starting a match' }])
    }
    const routing: ModelRoutingConfig = {
      profiles: stored.profiles.map((p) => ({
        ...p,
        baseUrl: normalizeProviderBaseUrl(p.kind, p.baseUrl),
      })),
      defaultProfileId: stored.defaultProfileId,
      ...(stored.roleOverrides === undefined ? {} : { roleOverrides: stored.roleOverrides }),
    }
    const errors: ConfigIssue[] = []
    try {
      validateModelRouting(routing, VALIDATION_ROLES)
    } catch (error) {
      errors.push(issueFromError(error))
    }
    errors.push(...this.missingCredentialIssues(routing))
    if (errors.length > 0) throw new ModelConfigError(errors)
    return routing
  }

  private credentialWarnings(routing: ModelRoutingConfig): ConfigIssue[] {
    return this.missingCredentialIssues(routing)
  }

  private missingCredentialIssues(routing: ModelRoutingConfig): ConfigIssue[] {
    const issues: ConfigIssue[] = []
    for (const profile of routing.profiles) {
      if (this.resolver.resolve(profile.apiKeyRef) !== undefined) continue
      issues.push({
        code: 'ERR_MODEL_CREDENTIAL_MISSING',
        message: `profile "${profile.id}" has no API key for ${profile.apiKeyRef}`,
        hint: `enter the key for ${profile.apiKeyRef} in the model settings page`,
        details: { profileId: profile.id, apiKeyRef: profile.apiKeyRef },
      })
    }
    return issues
  }
}
