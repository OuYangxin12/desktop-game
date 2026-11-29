/**
 * Token metering over the SDK event stream (design `r.observability`).
 *
 * The DSH runtime reports provider usage on `assistant/message` events. The
 * runtime only reads counters; prompt and completion text never enter the
 * audit trail, so metering cannot become a leak channel.
 *
 * @module @avalon/agent-runtime/metrics
 */

/** Aggregated usage of one turn. */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

/** Minimal structural view of a session event; the SDK owns the full type. */
interface UsageBearingEvent {
  type?: unknown
  data?: {
    usage?: {
      inputTokens?: unknown
      outputTokens?: unknown
      input?: unknown
      output?: unknown
    }
  }
}

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

/**
 * Sum provider usage across one turn's session events.
 * @param events - `RunResult.events`.
 */
export function extractTokenUsage(events: readonly unknown[]): TokenUsage {
  let inputTokens = 0
  let outputTokens = 0
  for (const raw of events) {
    const event = raw as UsageBearingEvent
    if (event?.type !== 'assistant/message' || event.data?.usage === undefined) continue
    const usage = event.data.usage
    inputTokens += toCount(usage.inputTokens ?? usage.input)
    outputTokens += toCount(usage.outputTokens ?? usage.output)
  }
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
}
