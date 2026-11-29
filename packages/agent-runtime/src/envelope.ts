/**
 * `AgentTurnEnvelope` parsing and schema validation (design §3.2 (3),
 * anomaly rule E3).
 *
 * The runtime only validates the envelope *shape*: unknown or illegal game
 * moves (a wrong team size, a blue player voting `fail`, an assassin naming a
 * teammate) stay the engine's business, because only the engine knows the
 * authoritative state and must report the exact E1/E2/E7 error code.
 *
 * @module @avalon/agent-runtime/envelope
 */

// design: avalon#i.agent-action

import { AgentRuntimeError } from './errors.ts'
import {
  ACTION_TYPES,
  type ActionType,
  type AgentTurnEnvelope,
  type SeatId,
  type StructuredAction,
} from './types.ts'

/** Hard cap the engine applies to every public speech (design E6). */
export const PUBLIC_SPEECH_HARD_LIMIT = 300

const SEAT_IDS: readonly SeatId[] = ['seat-1', 'seat-2', 'seat-3', 'seat-4', 'seat-5']

function invalid(reason: string, details: Record<string, unknown> = {}): AgentRuntimeError {
  return new AgentRuntimeError('ERR_AGENT_ENVELOPE_INVALID', `agent turn output failed schema validation: ${reason}`, {
    hint: 'return one JSON object with privateThought (string), optional publicSpeech (string) and a typed action',
    details: { reason, ...details },
  })
}

/** Strip a single surrounding markdown code fence, a common model formatting habit. */
function stripCodeFence(raw: string): string {
  const trimmed = raw.trim()
  const match = /^```(?:json|JSON)?\s*\n?([\s\S]*?)\n?```$/.exec(trimmed)
  return match?.[1]?.trim() ?? trimmed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateAction(action: unknown): StructuredAction {
  if (!isRecord(action)) throw invalid('action must be an object')
  const type = action.type
  if (typeof type !== 'string' || !(ACTION_TYPES as readonly string[]).includes(type)) {
    throw invalid('action.type must be one of propose_team, vote, mission, assassinate, speak_only', {
      actionType: typeof type === 'string' ? type : null,
    })
  }
  switch (type as ActionType) {
    case 'propose_team': {
      const team = action.team
      if (!Array.isArray(team) || team.length === 0) throw invalid('propose_team.team must be a non-empty array')
      for (const seat of team) {
        if (typeof seat !== 'string' || !(SEAT_IDS as readonly string[]).includes(seat)) {
          throw invalid('propose_team.team must contain only seat-1..seat-5')
        }
      }
      return { type: 'propose_team', team: team as SeatId[] }
    }
    case 'vote': {
      if (action.vote !== 'approve' && action.vote !== 'reject') {
        throw invalid('vote.vote must be "approve" or "reject"', { vote: action.vote ?? null })
      }
      return { type: 'vote', vote: action.vote }
    }
    case 'mission': {
      if (action.card !== 'success' && action.card !== 'fail') {
        throw invalid('mission.card must be "success" or "fail"', { card: action.card ?? null })
      }
      return { type: 'mission', card: action.card }
    }
    case 'assassinate': {
      if (typeof action.targetSeat !== 'string' || !(SEAT_IDS as readonly string[]).includes(action.targetSeat)) {
        throw invalid('assassinate.targetSeat must be seat-1..seat-5', { targetSeat: action.targetSeat ?? null })
      }
      return { type: 'assassinate', targetSeat: action.targetSeat as SeatId }
    }
    case 'speak_only':
      return { type: 'speak_only' }
    default:
      throw invalid('unsupported action type')
  }
}

/**
 * Parse and validate one model reply.
 * @param raw - assistant text as returned by the model.
 * @param options - optional expected action types for the current phase.
 * @returns the validated envelope.
 * @throws AgentRuntimeError `ERR_AGENT_ENVELOPE_INVALID` with a machine-readable reason.
 */
export function parseAgentTurnEnvelope(
  raw: string,
  options: { expectedActionTypes?: readonly ActionType[] } = {},
): AgentTurnEnvelope {
  if (typeof raw !== 'string' || raw.trim().length === 0) throw invalid('empty_output')

  const text = stripCodeFence(raw)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw invalid('invalid_json', { outputLength: raw.length })
  }
  if (!isRecord(parsed)) throw invalid('top_level_value_must_be_an_object')

  const privateThought = parsed.privateThought
  if (typeof privateThought !== 'string' || privateThought.trim().length === 0) {
    throw invalid('privateThought must be a non-empty string')
  }
  const publicSpeech = parsed.publicSpeech
  if (publicSpeech !== undefined && typeof publicSpeech !== 'string') {
    throw invalid('publicSpeech must be a string when present')
  }
  if (parsed.action === undefined) throw invalid('action is required')
  const action = validateAction(parsed.action)

  const expected = options.expectedActionTypes
  if (expected !== undefined && expected.length > 0 && !expected.includes(action.type)) {
    throw invalid(`action.type "${action.type}" is not allowed in this phase`, {
      actionType: action.type,
      expectedActionTypes: [...expected],
    })
  }

  return {
    privateThought,
    ...(publicSpeech === undefined ? {} : { publicSpeech }),
    action,
  }
}

/**
 * Truncate a public speech to the engine's hard cap (design E6).
 * Counts Unicode code points so CJK text is not cut mid-character.
 */
export function truncatePublicSpeech(
  text: string,
  limit: number = PUBLIC_SPEECH_HARD_LIMIT,
): { text: string; truncated: boolean } {
  const points = Array.from(text)
  if (points.length <= limit) return { text, truncated: false }
  return { text: points.slice(0, limit).join(''), truncated: true }
}
