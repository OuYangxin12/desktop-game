/**
 * Deterministic visibility projection & sealed ballot enforcement.
 * Enforces default-deny on unlabeled events, GM blindness before terminal phase,
 * M1 privateThought suppression, and sealed ballot isolation.
 */

import type {
  EngineError,
  GameEvent,
  ProjectedGameEvent,
  RecipientId,
  RoleVisibilityMatrix,
  ScopedFeed,
  SealedBallotRecord,
} from './types.ts'

const SENSITIVE_KEYS = new Set(['privateThought', 'privateThoughts'])

/**
 * Deep-clones an object while removing any privateThought fields so they can
 * never leak into projected feeds or UI payloads.
 */
// design: avalon#inv.zero-leak
export function sanitizePayload(value: unknown): Record<string, unknown> {
  const strip = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      return input.map((item) => strip(item))
    }
    if (input !== null && typeof input === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(input)) {
        if (SENSITIVE_KEYS.has(k)) continue
        out[k] = strip(v)
      }
      return out
    }
    return input
  }
  const cleaned = strip(value)
  if (cleaned !== null && typeof cleaned === 'object' && !Array.isArray(cleaned)) {
    return cleaned as Record<string, unknown>
  }
  return {}
}

function isEventVisibleToRecipient(
  event: GameEvent,
  recipientId: RecipientId,
  roleMatrix: RoleVisibilityMatrix,
  phase: string,
): boolean {
  const vis = event.visibility
  // Default-deny: events without an explicit visibility label are internal-only.
  // design: avalon#i.visibility-filter
  if (!vis) {
    return false
  }

  switch (vis.kind) {
    case 'internal_audit':
      return false

    case 'sealed_ballot':
      // Raw sealed ballot submissions are NEVER projected directly; only the
      // engine-committed reveal summary (public event) is projected after reveal.
      // design: avalon#inv.blind-ballot-box
      return false

    case 'public':
      return true

    case 'seats': {
      // GM never sees seat-private events; terminal reveal uses terminal_reveal.
      // design: avalon#inv.gm-blind
      if (recipientId === 'gm') {
        return false
      }
      if (recipientId === 'ui_human') {
        return Boolean(roleMatrix.humanSeatId && vis.seatIds.includes(roleMatrix.humanSeatId))
      }
      return vis.seatIds.includes(recipientId)
    }

    case 'roles': {
      if (recipientId === 'gm') {
        return false
      }
      const targetSeat = recipientId === 'ui_human' ? roleMatrix.humanSeatId : recipientId
      if (!targetSeat) return false
      const role = roleMatrix.seatRoles[targetSeat]
      return Boolean(role && vis.roles.includes(role))
    }

    case 'terminal_reveal': {
      // Only unlock when both the event and roleMatrix recognize this phase as terminal.
      // design: avalon#inv.gm-blind
      if (!vis.revealOnPhases.includes(phase) || !roleMatrix.terminalPhases.includes(phase)) {
        return false
      }
      return vis.recipients.includes(recipientId)
    }

    default:
      return false
  }
}

/**
 * Projects the authoritative global event log to a recipient's scoped feed.
 * Optionally freezes projection at `maxSeq` for simultaneous sealed rounds.
 */
// design: avalon#i.visibility-filter
export function projectEvents(
  globalEvents: readonly GameEvent[],
  recipientId: RecipientId,
  roleMatrix: RoleVisibilityMatrix,
  phase: string,
  maxSeq?: number,
): ScopedFeed {
  const projected: ProjectedGameEvent[] = []
  let highestSeq = 0

  for (const event of globalEvents) {
    if (maxSeq !== undefined && event.seq > maxSeq) {
      continue
    }
    if (event.seq > highestSeq) {
      highestSeq = event.seq
    }
    if (!isEventVisibleToRecipient(event, recipientId, roleMatrix, phase)) {
      continue
    }
    projected.push({
      seq: event.seq,
      timestamp: event.timestamp,
      type: event.type,
      phase: event.phase,
      stepSeq: event.stepSeq,
      ...(event.actorId !== undefined ? { actorId: event.actorId } : {}),
      payload: sanitizePayload(event.payload),
    })
  }

  return {
    recipientId,
    phase,
    frozenAtSeq: maxSeq !== undefined ? Math.min(maxSeq, highestSeq) : highestSeq,
    events: projected,
  }
}

export type ReadBallotBoxResult =
  | {
      ok: true
      batchId: string
      revealMode: 'full'
      submissions: Record<string, unknown>
    }
  | {
      ok: true
      batchId: string
      revealMode: 'aggregate_only'
      aggregateCounts: Record<string, number>
    }
  | {
      ok: false
      error: EngineError
    }

/**
 * Enforces sealed ballot box access rules (`ERR_BALLOT_SEALED` before reveal;
 * aggregate-only boxes never expose per-voter choices even after reveal).
 */
// design: avalon#inv.blind-ballot-box
export function readBallotBox(
  ballotBox: SealedBallotRecord | undefined,
  _requesterId: RecipientId,
): ReadBallotBoxResult {
  if (!ballotBox || !ballotBox.revealed) {
    return {
      ok: false,
      error: {
        code: 'ERR_BALLOT_SEALED',
        message: `Ballot box${ballotBox ? ` '${ballotBox.batchId}'` : ''} is sealed until all required voters submit.`,
      },
    }
  }

  if (ballotBox.revealMode === 'aggregate_only') {
    return {
      ok: true,
      batchId: ballotBox.batchId,
      revealMode: 'aggregate_only',
      aggregateCounts: { ...(ballotBox.aggregateCounts ?? {}) },
    }
  }

  return {
    ok: true,
    batchId: ballotBox.batchId,
    revealMode: 'full',
    submissions: { ...ballotBox.submissions },
  }
}

export class VisibilityFilter {
  projectEvents(
    globalEvents: readonly GameEvent[],
    recipientId: RecipientId,
    roleMatrix: RoleVisibilityMatrix,
    phase: string,
    maxSeq?: number,
  ): ScopedFeed {
    return projectEvents(globalEvents, recipientId, roleMatrix, phase, maxSeq)
  }

  readBallotBox(ballotBox: SealedBallotRecord | undefined, requesterId: RecipientId): ReadBallotBoxResult {
    return readBallotBox(ballotBox, requesterId)
  }
}
