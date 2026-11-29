/**
 * Per-role session configuration consumed by the child-side plugin.
 *
 * The document is written by the runtime before the DSH child starts and read
 * by `session-plugin.ts` on `agent/created`. It carries prompts, model routes,
 * output caps and timeouts, never credentials.
 *
 * @module @avalon/agent-runtime/session-config
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { NormalizedRouting } from './config.ts'
import type { AgentRoleBinding, SeatOrGm } from './types.ts'

/** Version of the session config document understood by the plugin. */
export const SESSION_CONFIG_VERSION = 1

/** One session entry: everything the plugin needs to shape a single agent. */
export interface SessionRoleConfig {
  role?: string
  systemPrompt?: string
  suppressRuntimeContext?: boolean
  provider?: string
  model?: string
  maxTokens?: number
  timeoutMs?: number
}

/** Whole document keyed by DSH session id. */
export interface SessionConfigDocument {
  version: number
  matchId?: string
  sessions: Record<string, SessionRoleConfig>
}

/**
 * Build the session config for the bound roles.
 * @param routing - validated routing.
 * @param roles - role bindings with their system prompts.
 * @param matchId - optional correlation id.
 */
export function buildSessionConfig(
  routing: NormalizedRouting,
  roles: readonly AgentRoleBinding[],
  matchId?: string,
): SessionConfigDocument {
  const sessions: Record<string, SessionRoleConfig> = {}
  for (const binding of roles) {
    const route = routing.routes.get(binding.role as SeatOrGm)
    if (!route) continue
    sessions[route.sessionId] = {
      role: route.role,
      systemPrompt: binding.systemPrompt,
      suppressRuntimeContext: true,
      provider: route.providerRoute,
      model: route.model,
      ...(route.maxTokens === undefined ? {} : { maxTokens: route.maxTokens }),
      ...(route.timeoutMs === undefined ? {} : { timeoutMs: route.timeoutMs }),
    }
  }
  return {
    version: SESSION_CONFIG_VERSION,
    ...(matchId === undefined ? {} : { matchId }),
    sessions,
  }
}

/** Write the session config with owner-only permissions and return its path. */
export function writeSessionConfig(path: string, document: SessionConfigDocument): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
  return path
}
