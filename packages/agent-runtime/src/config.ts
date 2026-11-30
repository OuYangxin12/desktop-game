/**
 * Validation and resolution of the user's model configuration (design
 * `i.model-profile`, `c.model-config`).
 *
 * Validation runs before a match starts, so a missing profile, an illegal
 * override or an unresolvable credential blocks the match with an actionable
 * error instead of failing mid-turn (design: "开局前缺配或非法配置阻断报错").
 *
 * @module @avalon/agent-runtime/config
 */

// design: avalon#i.model-profile

import { AgentRuntimeError } from './errors.ts'
import { isCredentialRef } from './credentials.ts'
import {
  SEAT_OR_GM,
  type AgentRoleBinding,
  type ModelProfile,
  type ModelProviderKind,
  type ModelRoutingConfig,
  type RoleRoute,
  type SeatOrGm,
} from './types.ts'

const PROFILE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const MAX_MESSAGE_TOKENS = 1_000_000
const MAX_TIMEOUT_MS = 600_000

/** Profile with its resolved DSH provider route. */
export interface NormalizedProfile {
  profile: ModelProfile
  /** Provider route name handed to `agent.model.select` / `initialize`. */
  providerRoute: string
}

/** Fully resolved routing for the roles bound to this runtime. */
export interface NormalizedRouting {
  profiles: NormalizedProfile[]
  defaultProfileId: string
  /** Role routes in canonical order, only for bound roles. */
  routes: Map<SeatOrGm, RoleRoute>
  /** Distinct credential references the active profiles need. */
  credentialRefs: string[]
  deepseekProfileId: string | null
  openaiProfiles: NormalizedProfile[]
}

/**
 * Normalize provider `baseUrl` by trimming whitespace, stripping redundant
 * trailing slashes, and stripping endpoint suffixes (`.../chat/completions` for
 * `openai-compatible`, `.../messages` for `deepseek-official`) that callers
 * commonly paste instead of the API root URL.
 */
export function normalizeProviderBaseUrl(kind: ModelProviderKind, baseUrl: string): string {
  const trimmed = baseUrl.trim()
  if (trimmed.length === 0) return trimmed
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return trimmed
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return trimmed
  }
  let pathname = parsed.pathname.replace(/\/+$/, '')
  if (kind === 'openai-compatible') {
    pathname = pathname.replace(/\/chat\/completions$/i, '')
  } else if (kind === 'deepseek-official') {
    pathname = pathname.replace(/\/messages$/i, '')
  }
  pathname = pathname.replace(/\/+$/, '')
  parsed.pathname = pathname || '/'
  const normalized = parsed.toString()
  return parsed.pathname === '/' && !parsed.search && !parsed.hash ? normalized.slice(0, -1) : normalized
}

function invalidField(profileId: string, field: string, reason: string): AgentRuntimeError {
  return new AgentRuntimeError(
    'ERR_MODEL_CONFIG_INVALID_FIELD',
    `model profile "${profileId}" has an invalid ${field}: ${reason}`,
    { hint: `fix profiles[${profileId}].${field} in the model settings`, details: { profileId, field } },
  )
}

function assertProfileShape(profile: ModelProfile): void {
  if (typeof profile.id !== 'string' || !PROFILE_ID_PATTERN.test(profile.id)) {
    throw invalidField(String(profile.id), 'id', 'use 1-64 letters, digits, dot, dash or underscore')
  }
  if (profile.kind !== 'deepseek-official' && profile.kind !== 'openai-compatible') {
    throw invalidField(profile.id, 'kind', 'use "deepseek-official" or "openai-compatible"')
  }
  if (typeof profile.baseUrl !== 'string' || profile.baseUrl.length === 0) {
    throw invalidField(profile.id, 'baseUrl', 'an absolute http(s) URL is required')
  }
  let parsed: URL
  try {
    parsed = new URL(profile.baseUrl)
  } catch {
    throw invalidField(profile.id, 'baseUrl', 'not a parsable URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidField(profile.id, 'baseUrl', 'only http(s) endpoints are supported')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw invalidField(profile.id, 'baseUrl', 'must not embed credentials; use apiKeyRef instead')
  }
  if (typeof profile.model !== 'string' || profile.model.trim().length === 0) {
    throw invalidField(profile.id, 'model', 'a non-empty model id is required')
  }
  if (!isCredentialRef(profile.apiKeyRef)) {
    throw invalidField(profile.id, 'apiKeyRef', 'use a POSIX identifier such as GAME_DEEPSEEK_KEY')
  }
  if (profile.maxTokens !== undefined) {
    if (!Number.isInteger(profile.maxTokens) || profile.maxTokens <= 0 || profile.maxTokens > MAX_MESSAGE_TOKENS) {
      throw invalidField(profile.id, 'maxTokens', `use an integer between 1 and ${MAX_MESSAGE_TOKENS}`)
    }
  }
  if (profile.timeoutMs !== undefined) {
    if (!Number.isInteger(profile.timeoutMs) || profile.timeoutMs <= 0 || profile.timeoutMs > MAX_TIMEOUT_MS) {
      throw invalidField(profile.id, 'timeoutMs', `use an integer between 1 and ${MAX_TIMEOUT_MS}`)
    }
  }
  if (profile.contextWindow !== undefined) {
    if (!Number.isInteger(profile.contextWindow) || profile.contextWindow <= 0) {
      throw invalidField(profile.id, 'contextWindow', 'use a positive integer')
    }
  }
  if (profile.headers !== undefined) {
    if (typeof profile.headers !== 'object' || profile.headers === null || Array.isArray(profile.headers)) {
      throw invalidField(profile.id, 'headers', 'must be a string-to-string map')
    }
    for (const [key, value] of Object.entries(profile.headers)) {
      if (!HEADER_NAME_PATTERN.test(key)) {
        throw invalidField(profile.id, 'headers', `invalid HTTP header name "${key}"`)
      }
      if (typeof value !== 'string' || /[\r\n]/.test(value)) {
        throw invalidField(profile.id, 'headers', `header "${key}" must be a single-line string`)
      }
    }
  }
}

/** Build the DSH provider route key for one profile; `deepseek-official` is fixed by its adapter. */
function providerRouteFor(profile: ModelProfile, usedRoutes: Set<string>): string {
  if (profile.kind === 'deepseek-official') return 'deepseek-official'
  const base = `avalon-${profile.id.replace(/[^A-Za-z0-9-]/g, '-').toLowerCase()}`
  let route = base
  let suffix = 2
  while (usedRoutes.has(route)) route = `${base}-${suffix++}`
  return route
}

/**
 * Validate the routing config and resolve one route per bound role.
 * @param config - user configuration.
 * @param roles - role bindings that will actually be served.
 */
export function validateModelRouting(
  config: ModelRoutingConfig,
  roles: readonly AgentRoleBinding[],
): NormalizedRouting {
  if (!Array.isArray(config.profiles) || config.profiles.length === 0) {
    throw new AgentRuntimeError('ERR_MODEL_CONFIG_EMPTY', 'at least one model profile is required', {
      hint: 'add a profile with kind, baseUrl, model and apiKeyRef',
      details: {},
    })
  }

  const seen = new Set<string>()
  for (const profile of config.profiles) {
    assertProfileShape(profile)
    if (seen.has(profile.id)) {
      throw new AgentRuntimeError('ERR_MODEL_CONFIG_DUPLICATE_PROFILE', `duplicate model profile id "${profile.id}"`, {
        hint: 'give every profile a unique id',
        details: { profileId: profile.id },
      })
    }
    seen.add(profile.id)
  }

  const usedRoutes = new Set<string>()
  const normalized: NormalizedProfile[] = []
  const deepseekProfiles: ModelProfile[] = []
  for (const rawProfile of config.profiles) {
    const normalizedHeaders = rawProfile.headers === undefined
      ? undefined
      : Object.fromEntries(
        Object.entries(rawProfile.headers).map(([k, v]) => [k.trim(), v.trim()]),
      )
    const profile: ModelProfile = {
      ...rawProfile,
      baseUrl: normalizeProviderBaseUrl(rawProfile.kind, rawProfile.baseUrl),
      ...(normalizedHeaders === undefined ? {} : { headers: normalizedHeaders }),
    }
    if (profile.kind === 'deepseek-official') deepseekProfiles.push(profile)
    const providerRoute = providerRouteFor(profile, usedRoutes)
    usedRoutes.add(providerRoute)
    normalized.push({ profile, providerRoute })
  }
  if (deepseekProfiles.length > 1) {
    throw new AgentRuntimeError(
      'ERR_MODEL_CONFIG_PROVIDER_ROUTE_CONFLICT',
      `only one "deepseek-official" profile can be served per DSH process, got ${deepseekProfiles.length}`,
      {
        hint: 'keep one Messages-protocol profile and route the other models through openai-compatible gateways',
        details: { profileIds: deepseekProfiles.map((profile) => profile.id) },
      },
    )
  }

  const byId = new Map(normalized.map((entry) => [entry.profile.id, entry]))
  if (typeof config.defaultProfileId !== 'string' || !byId.has(config.defaultProfileId)) {
    throw new AgentRuntimeError(
      'ERR_MODEL_CONFIG_UNKNOWN_DEFAULT',
      `defaultProfileId "${String(config.defaultProfileId)}" does not name a configured profile`,
      { hint: 'set defaultProfileId to one of the profile ids', details: { defaultProfileId: config.defaultProfileId } },
    )
  }

  const overrides = config.roleOverrides ?? {}
  const routes = new Map<SeatOrGm, RoleRoute>()
  const credentialRefs = new Set<string>()

  for (const role of Object.keys(overrides)) {
    if (!(SEAT_OR_GM as readonly string[]).includes(role)) {
      throw new AgentRuntimeError('ERR_MODEL_CONFIG_UNKNOWN_ROLE', `roleOverrides names unknown role "${role}"`, {
        hint: `use gm or seat-1..seat-5`,
        details: { role },
      })
    }
    const profileId = overrides[role as SeatOrGm]
    if (typeof profileId !== 'string' || !byId.has(profileId)) {
      throw new AgentRuntimeError(
        'ERR_MODEL_CONFIG_UNKNOWN_PROFILE',
        `roleOverrides.${role} references profile "${String(profileId)}" which is not configured`,
        { hint: 'add the profile or point the override at an existing id', details: { role, profileId } },
      )
    }
  }

  for (const binding of roles) {
    if (!(SEAT_OR_GM as readonly string[]).includes(binding.role)) {
      throw new AgentRuntimeError('ERR_MODEL_CONFIG_UNKNOWN_ROLE', `role binding names unknown role "${String(binding.role)}"`, {
        hint: 'use gm or seat-1..seat-5',
        details: { role: binding.role },
      })
    }
    if (typeof binding.systemPrompt !== 'string' || binding.systemPrompt.trim().length === 0) {
      throw new AgentRuntimeError('ERR_MODEL_CONFIG_INVALID_FIELD', `role ${binding.role} has an empty system prompt`, {
        hint: 'provide a per-role system prompt',
        details: { role: binding.role, field: 'systemPrompt' },
      })
    }
    if (routes.has(binding.role)) {
      throw new AgentRuntimeError('ERR_MODEL_CONFIG_INVALID_FIELD', `role ${binding.role} is bound twice`, {
        hint: 'bind every role once',
        details: { role: binding.role, field: 'roles' },
      })
    }
    const profileId = overrides[binding.role] ?? config.defaultProfileId
    const entry = byId.get(profileId) as NormalizedProfile
    const profile = entry.profile
    credentialRefs.add(profile.apiKeyRef)
    routes.set(binding.role, {
      role: binding.role,
      sessionId: binding.sessionId ?? binding.role,
      profileId: profile.id,
      providerRoute: entry.providerRoute,
      model: profile.model,
      ...(profile.maxTokens === undefined ? {} : { maxTokens: profile.maxTokens }),
      ...(profile.timeoutMs === undefined ? {} : { timeoutMs: profile.timeoutMs }),
      apiKeyRef: profile.apiKeyRef,
    })
  }

  return {
    profiles: normalized,
    defaultProfileId: config.defaultProfileId,
    routes,
    credentialRefs: [...credentialRefs],
    deepseekProfileId: deepseekProfiles[0]?.id ?? null,
    openaiProfiles: normalized.filter((entry) => entry.profile.kind === 'openai-compatible'),
  }
}

/** Convenience lookup of one profile by id. */
export function profileById(routing: NormalizedRouting, profileId: string): NormalizedProfile | undefined {
  return routing.profiles.find((entry) => entry.profile.id === profileId)
}

/** The routing profile kind that maps to a DSH adapter, exposed for diagnostics. */
export function adapterNameFor(kind: ModelProviderKind): string {
  return kind === 'deepseek-official' ? 'llm-deepseek-api-key' : 'llm-pi-ai'
}
