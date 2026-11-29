/**
 * Spike Cordis plugin: per-Session system prompt isolation and per-Session model routing
 * inside a single DSH subprocess.
 * Uses type-only imports so it loads cleanly from outside deepseek-harness/node_modules.
 */

import { existsSync, readFileSync } from 'node:fs'
import type { Context } from '../../deepseek-harness/vendor/cordis/src/index.ts'
import type { Agent } from '../../deepseek-harness/packages/core/agent/src/index.ts'
import type { ReasoningEffortId } from '../../deepseek-harness/packages/core/llm/src/index.ts'

export interface SessionRoleConfig {
  systemPrompt?: string
  suppressRuntimeContext?: boolean
  provider?: string
  model?: string
  reasoningEffort?: string
  maxTokens?: number
}

export type SessionRoleConfigMap = Record<string, SessionRoleConfig>

export const name = 'avalon-session-isolation'
export const inject = ['agents', 'systemPrompt']

const PERSONA_PREFIX_SECTION = 'deployment:persona-prefix'

function loadRoleConfig(): SessionRoleConfigMap {
  const filePath = process.env.AVALON_SESSION_CONFIG_PATH
  if (!filePath || !existsSync(filePath)) return {}
  return JSON.parse(readFileSync(filePath, 'utf8')) as SessionRoleConfigMap
}

export function apply(ctx: Context): void {
  const applyForAgent = (agent: Agent) => {
    const map = loadRoleConfig()
    const entry = map[agent.id]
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
      agent.model.select({
        provider: entry.provider,
        model: entry.model,
        ...(entry.reasoningEffort
          ? { reasoningEffort: entry.reasoningEffort as ReasoningEffortId }
          : {}),
      })
    }
    if (entry.maxTokens !== undefined) {
      const maxTokens = entry.maxTokens
      agent.ctx.on('agent/request', async (_payload, next) => {
        const proposed = await next()
        return { ...proposed, maxTokens }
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
