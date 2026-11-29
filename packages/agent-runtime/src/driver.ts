/**
 * Adapter that exposes `DshAgentRuntime` as the generic engine's
 * `AgentTurnDriver` (design `r.model-config`, `i.agent-action`).
 *
 * Division of responsibility:
 * - the engine owns phase legality, E1/E2/E7 action checks, E3 schema retries,
 *   E5 timeout retries and E9 degradation;
 * - the runtime owns model routing, transport isolation, credential hygiene,
 *   raw text capture and per-turn metering.
 *
 * Therefore this adapter runs the runtime with `maxAttempts: 1` and
 * `validateEnvelope: false`: it returns the raw assistant text and the engine
 * parses and validates it exactly once, in one place.
 *
 * @module @avalon/agent-runtime/driver
 */

// design: avalon#r.model-config
// design: avalon#i.agent-action

import { AgentRuntimeError } from './errors.ts'
import type { DshAgentRuntime } from './runtime.ts'
import { SEAT_OR_GM, type AgentTurnResult, type SeatOrGm } from './types.ts'
import type {
  AgentTurnDriver,
  AgentTurnRequest,
  AgentTurnResult as EngineAgentTurnResult,
} from '../../engine/src/types.ts'

/** How the engine's per-turn `systemPrompt` reaches the model. */
export type SystemPromptMode =
  /** Prefix it to the user prompt, so engine retry feedback survives (default). */
  | 'prepend'
  /** Ignore it and rely on the role prompt bound to the DSH session at start. */
  | 'bound'

/** Adapter options. */
export interface AgentTurnDriverOptions {
  /** Runtime-side attempts; defaults to 1 because the engine retries. */
  maxAttempts?: number
  /** Backoff between runtime attempts, only meaningful when `maxAttempts > 1`. */
  retryDelayMs?: number
  /** Defaults to `prepend`. */
  systemPromptMode?: SystemPromptMode
  /** Observer for engine-side audit; receives the runtime turn result. */
  onTurn?: (request: AgentTurnRequest, result: AgentTurnResult) => void
}

/** Map an engine actor id onto a runtime role. */
function roleOfActor(actorId: string): SeatOrGm {
  if (actorId === 'gm') return 'gm'
  if ((SEAT_OR_GM as readonly string[]).includes(actorId)) return actorId as SeatOrGm
  throw new AgentRuntimeError('ERR_RUNTIME_SESSION_UNKNOWN', `actor "${actorId}" cannot be served by the DSH runtime`, {
    hint: 'bind the GM or seat-1..seat-5; no other actor owns a model session',
    details: { actorId },
  })
}

/** Compose the prompt the DSH session receives for this turn. */
function composeInput(request: AgentTurnRequest, mode: SystemPromptMode): string {
  if (mode === 'bound' || request.systemPrompt === undefined || request.systemPrompt.length === 0) {
    return request.userPrompt
  }
  return `${request.systemPrompt}\n\n${request.userPrompt}`
}

/**
 * Build an `AgentTurnDriver` backed by one running runtime.
 *
 * The driver ignores `request.sessionId`: the runtime binds one DSH session per
 * role at start, which keeps role prompts and model routes stable across turns
 * and page refreshes (design E8).
 *
 * @param runtime - started runtime instance.
 * @param options - retry ownership and prompt composition.
 */
export function createAgentTurnDriver(
  runtime: DshAgentRuntime,
  options: AgentTurnDriverOptions = {},
): AgentTurnDriver {
  const maxAttempts = options.maxAttempts ?? 1
  const systemPromptMode = options.systemPromptMode ?? 'prepend'

  return {
    async runTurn(request: AgentTurnRequest, signal?: AbortSignal): Promise<EngineAgentTurnResult> {
      const role = roleOfActor(String(request.actorId))
      const turn = await runtime.runTurn(role, composeInput(request, systemPromptMode), {
        maxAttempts,
        validateEnvelope: false,
        ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
        ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        ...(signal === undefined ? {} : { signal }),
        stepLabel: `${request.phase}#${request.stepSeq}:${String(request.actorId)}`,
      })
      options.onTurn?.(request, turn)
      return {
        rawText: turn.rawText,
        ...(turn.envelope === undefined
          ? {}
          : { envelope: turn.envelope as unknown as EngineAgentTurnResult['envelope'] }),
        durationMs: Math.round(turn.metrics.latencyMs),
        usage: {
          inputTokens: turn.metrics.inputTokens,
          outputTokens: turn.metrics.outputTokens,
          totalTokens: turn.metrics.totalTokens,
        },
        modelInfo: {
          provider: turn.metrics.providerRoute,
          model: turn.metrics.model,
        },
      }
    },
  }
}
