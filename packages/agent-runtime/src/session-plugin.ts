/**
 * Child-side Cordis plugin: per-Session system prompt and model routing inside
 * one isolated DSH subprocess (design `d.h`, `a.dsh-multi-session`,
 * `f.spike-mode-a`).
 *
 * Loaded by the generated patch via `file://` and configured through
 * `AVALON_RUNTIME_SESSION_CONFIG`. It is deliberately the only game-specific
 * code running inside the child: the SDK's own JSON-RPC server cannot set a
 * per-session prompt or model, and this plugin fills exactly that gap without
 * touching the upstream sources.
 *
 * Type-only imports keep the module loadable from outside the upstream
 * workspace's dependency graph.
 *
 * @module @avalon/agent-runtime/session-plugin
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

/**
 * Minimal structural view of the Cordis and agent surfaces used here. The
 * upstream types live in a project-reference graph that is only valid under the
 * harness's own tsconfig; M0 (`f.spike-mode-a`) and the runtime spec prove these
 * signatures against the real runtime.
 */
interface SystemPromptFacade {
  section(options: { name: string; order: number; text: string; interpolate: boolean }): void
  suppressRuntimeContext(): void
}

interface AgentFacade {
  id: string
  ctx: {
    systemPrompt: SystemPromptFacade
    on(eventName: 'agent/request', handler: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): void
  }
  model: { select(selection: { provider: string; model: string }): void }
}

interface PiAiRequestHeaderContext {
  provider: string
  model: string
  baseURL: string
  sessionId?: string
  purpose?: string
}

interface ContextFacade {
  agents: { list(): AgentFacade[] }
  systemPrompt: { getSectionOrder(name: string): number }
  on(eventName: 'agent/created', handler: (payload: { agent: AgentFacade }) => void): void
  on(
    eventName: 'llm-pi-ai/request-headers',
    handler: (request: PiAiRequestHeaderContext, headers: Headers, next: () => Headers) => Headers,
  ): void
}

/** Normalized per-session entry; unknown fields are ignored. */
interface SessionRoleConfig {
  systemPrompt?: string
  suppressRuntimeContext?: boolean
  provider?: string
  model?: string
  maxTokens?: number
}

interface SessionConfigDocument {
  version?: number
  sessions?: Record<string, SessionRoleConfig>
}

type SessionConfigMap = Record<string, SessionRoleConfig>

export const name = 'avalon-agent-runtime-isolation'
export const inject = ['agents', 'systemPrompt']

const CONFIG_ENV = 'AVALON_RUNTIME_SESSION_CONFIG'
const PERSONA_PREFIX_SECTION = 'deployment:persona-prefix'

function loadSessionConfig(): SessionConfigMap {
  const filePath = process.env[CONFIG_ENV]
  if (!filePath || !existsSync(filePath)) return {}
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as SessionConfigDocument | SessionConfigMap
  // Accept both the versioned document and a bare session map so the plugin
  // stays usable from the M0 spike scripts.
  if (parsed !== null && typeof parsed === 'object' && 'sessions' in parsed) {
    return (parsed as SessionConfigDocument).sessions ?? {}
  }
  return parsed as SessionConfigMap
}

function isOpenCodeHost(baseURL: string): boolean {
  try {
    const host = new URL(baseURL).hostname.toLowerCase()
    return host === 'opencode.ai' || host.endsWith('.opencode.ai')
  } catch {
    return false
  }
}

export function apply(ctx: ContextFacade): void {
  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    if (isOpenCodeHost(request.baseURL)) {
      const sid = typeof request.sessionId === 'string' && request.sessionId.trim().length > 0
        ? request.sessionId.trim()
        : 'avalon-session'
      if (!headers.has('x-opencode-session')) {
        headers.set('x-opencode-session', sid)
      }
      if (!headers.has('x-opencode-request')) {
        headers.set('x-opencode-request', randomUUID())
      }
    }
    return next()
  })

  const applyForAgent = (agent: AgentFacade) => {
    const entry = loadSessionConfig()[agent.id]
    if (!entry) return

    if (entry.systemPrompt !== undefined) {
      agent.ctx.systemPrompt.section({
        name: PERSONA_PREFIX_SECTION,
        order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
        text: entry.systemPrompt,
        interpolate: false,
      })
    }
    if (entry.suppressRuntimeContext !== false) {
      agent.ctx.systemPrompt.suppressRuntimeContext()
    }
    if (entry.provider && entry.model) {
      agent.model.select({ provider: entry.provider, model: entry.model })
    }
    if (entry.maxTokens !== undefined) {
      const maxTokens = entry.maxTokens
      agent.ctx.on('agent/request', async (_payload, next) => {
        const proposed = await next()
        return { ...(proposed as Record<string, unknown>), maxTokens }
      })
    }
  }

  for (const agent of ctx.agents.list()) {
    applyForAgent(agent)
  }
  ctx.on('agent/created', ({ agent }) => {
    applyForAgent(agent)
  })
}
