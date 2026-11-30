/**
 * Generic deterministic tabletop game engine.
 * Handles match lifecycle, idempotency locks, sealed ballot isolation,
 * bounded AI retries (E1-E9), pause/abort recovery, and observability audits.
 */

import { truncatePublicSpeech } from './determinism.ts'
import { JsonlMatchStore, redactSecretsInText, redactUnknown } from './persistence.ts'
import type {
  ActorId,
  AgentTurnDriver,
  AgentTurnEnvelope,
  AgentTurnResult,
  AuditEntry,
  EngineError,
  EngineOptions,
  GameEvent,
  GameModule,
  IdempotencyKey,
  LegalActionSpec,
  MatchConfig,
  ModuleVisibilitySlice,
  NewGameEvent,
  PersistedMatchSnapshot,
  RecipientId,
  ScopedFeed,
  SealedBallotRecord,
  SeatId,
  SubmittedAction,
  VictoryResult,
} from './types.ts'
import { type ReadBallotBoxResult, sanitizePayload, VisibilityFilter } from './visibility-filter.ts'

function classifyDriverErrorCode(err: unknown): 'ERR_AGENT_TIMEOUT' | 'ERR_AGENT_REQUEST_FAILED' {
  if (typeof err === 'object' && err !== null) {
    const code = (err as { code?: unknown }).code
    if (code === 'ERR_AGENT_TIMEOUT') return 'ERR_AGENT_TIMEOUT'
    if (code === 'ERR_AGENT_REQUEST_FAILED') return 'ERR_AGENT_REQUEST_FAILED'
    const name = (err as { name?: unknown }).name
    if (name === 'TimeoutError') return 'ERR_AGENT_TIMEOUT'
  }
  const msg = err instanceof Error ? err.message : String(err)
  if (msg.includes('ERR_AGENT_TIMEOUT') || /\btimed out\b/i.test(msg)) {
    return 'ERR_AGENT_TIMEOUT'
  }
  return 'ERR_AGENT_REQUEST_FAILED'
}

interface MatchRecord<TState = unknown> {
  snapshot: PersistedMatchSnapshot<TState>
  events: GameEvent[]
  audits: AuditEntry[]
}

export type SubmitActionResult<TState = unknown> =
  | {
      ok: true
      snapshot: PersistedMatchSnapshot<TState>
      committedEvents: GameEvent[]
      victory: VictoryResult | null
    }
  | {
      ok: false
      error: EngineError
    }

export type AiTurnStepResult<TState = unknown> =
  | {
      ok: true
      usedFallback: boolean
      snapshot: PersistedMatchSnapshot<TState>
      committedEvents: GameEvent[]
      victory: VictoryResult | null
    }
  | {
      ok: false
      pausedOrAborted?: 'PAUSED_TECH_ERROR' | 'ABORTED_TECH_ERROR'
      error: EngineError
      snapshot: PersistedMatchSnapshot<TState>
    }

function makeIdempotencyString(key: IdempotencyKey): string {
  return `${key.matchId}::${key.phase}::${key.stepSeq}::${key.seatId}`
}

function parseAndValidateEnvelope(rawText: string, preParsed?: AgentTurnEnvelope): {
  ok: true
  envelope: AgentTurnEnvelope
} | {
  ok: false
  error: EngineError
} {
  let candidate: unknown = preParsed
  if (candidate === undefined) {
    const trimmed = rawText.trim()
    // Strip optional markdown code fences if a model wraps JSON in ```json ... ```
    const unwrapped = trimmed.startsWith('```')
      ? trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
      : trimmed
    try {
      candidate = JSON.parse(unwrapped)
    } catch {
      return {
        ok: false,
        error: {
          code: 'ERR_INVALID_SCHEMA',
          message: 'Agent output is not valid JSON.',
          retryableForAi: true,
        },
      }
    }
  }

  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return {
      ok: false,
      error: {
        code: 'ERR_INVALID_SCHEMA',
        message: 'AgentTurnEnvelope must be a JSON object.',
        retryableForAi: true,
      },
    }
  }

  const obj = candidate as Record<string, unknown>
  if (typeof obj.privateThought !== 'string') {
    return {
      ok: false,
      error: {
        code: 'ERR_INVALID_SCHEMA',
        message: 'AgentTurnEnvelope requires string field privateThought.',
        retryableForAi: true,
      },
    }
  }
  if (obj.publicSpeech !== undefined && typeof obj.publicSpeech !== 'string') {
    return {
      ok: false,
      error: {
        code: 'ERR_INVALID_SCHEMA',
        message: 'AgentTurnEnvelope field publicSpeech must be a string when present.',
        retryableForAi: true,
      },
    }
  }
  if (obj.action === null || typeof obj.action !== 'object' || Array.isArray(obj.action)) {
    return {
      ok: false,
      error: {
        code: 'ERR_INVALID_SCHEMA',
        message: 'AgentTurnEnvelope requires object field action.',
        retryableForAi: true,
      },
    }
  }

  return {
    ok: true,
    envelope: {
      privateThought: obj.privateThought,
      ...(obj.publicSpeech !== undefined ? { publicSpeech: obj.publicSpeech } : {}),
      action: obj.action as Record<string, unknown>,
    },
  }
}

export class GameEngine {
  private readonly store: JsonlMatchStore
  private readonly filter = new VisibilityFilter()
  private readonly matches = new Map<string, MatchRecord>()
  private readonly inFlightLocks = new Set<string>()
  private readonly publicSpeechMaxChars: number
  private readonly defaultAgentTimeoutMs: number
  private readonly maxSchemaRetries: number
  private readonly maxTimeoutRetries: number
  private readonly maxIllegalActionRetries: number
  private readonly retryBackoffMs: number
  private readonly maxTechResumes: number
  private readonly seatWindowFallbackLimit: number
  private readonly tableWindowFallbackLimit: number
  private readonly secretsToRedact: readonly string[]

  constructor(options: EngineOptions) {
    this.secretsToRedact = options.secretValuesToRedact ?? []
    this.store = new JsonlMatchStore(options.dataDir, this.secretsToRedact)
    this.publicSpeechMaxChars = options.publicSpeechMaxChars ?? 300
    this.defaultAgentTimeoutMs = options.defaultAgentTimeoutMs ?? 45_000
    this.maxSchemaRetries = options.maxSchemaRetries ?? 2
    this.maxTimeoutRetries = options.maxTimeoutRetries ?? 2
    this.maxIllegalActionRetries = options.maxIllegalActionRetries ?? 1
    this.retryBackoffMs = options.retryBackoffMs ?? 20
    this.maxTechResumes = options.maxTechResumes ?? 3
    this.seatWindowFallbackLimit = options.seatWindowFallbackLimit ?? 2
    this.tableWindowFallbackLimit = options.tableWindowFallbackLimit ?? 3
  }

  private getMatchOrThrow<TState>(matchId: string): MatchRecord<TState> {
    const rec = this.matches.get(matchId) as MatchRecord<TState> | undefined
    if (!rec) {
      throw new Error(`ERR_MATCH_NOT_FOUND: match '${matchId}' is not loaded in engine`)
    }
    return rec
  }

  private commitNewEvents(record: MatchRecord, rawEvents: readonly NewGameEvent[]): GameEvent[] {
    const now = new Date().toISOString()
    let nextSeq = record.snapshot.lastCommittedSeq
    const committed: GameEvent[] = []
    for (const ev of rawEvents) {
      nextSeq += 1
      const full: GameEvent = {
        ...ev,
        seq: nextSeq,
        timestamp: now,
        payload: redactUnknown(ev.payload, this.secretsToRedact),
      }
      record.events.push(full)
      committed.push(full)
    }
    record.snapshot.lastCommittedSeq = nextSeq
    record.snapshot.updatedAt = now
    this.store.appendEvents(record.snapshot.matchId, committed)
    return committed
  }

  private recordAudit(record: MatchRecord, partial: Omit<AuditEntry, 'seq' | 'timestamp' | 'matchId' | 'fallbackCounts'>): AuditEntry {
    const entry: AuditEntry = {
      seq: record.audits.length + 1,
      timestamp: new Date().toISOString(),
      matchId: record.snapshot.matchId,
      ...partial,
      ...(partial.privateThought !== undefined
        ? { privateThought: redactSecretsInText(partial.privateThought, this.secretsToRedact) }
        : {}),
      ...(partial.error !== undefined ? { error: redactUnknown(partial.error, this.secretsToRedact) } : {}),
      fallbackCounts: {
        windowTable: record.snapshot.windowFallbackTable,
        windowBySeat: { ...record.snapshot.windowFallbackBySeat },
        auditTotal: record.snapshot.auditFallbackTotal,
        techResumeCount: record.snapshot.techResumeCount,
      },
    }
    record.audits.push(entry)
    this.store.appendAudit(record.snapshot.matchId, entry)
    return entry
  }

  private ensureFrozenBatchSnapshot(record: MatchRecord, legal: LegalActionSpec): number | undefined {
    if (legal.mode !== 'simultaneous_sealed' || !legal.ballotBox) {
      return undefined
    }
    const batchId = legal.ballotBox.batchId
    if (record.snapshot.sealedBallots[batchId]?.revealed) {
      return undefined
    }
    const existingSeq = record.snapshot.frozenFeedSeqByBatch[batchId]
    if (existingSeq !== undefined) {
      return existingSeq
    }
    const frozenSeq = record.snapshot.lastCommittedSeq
    record.snapshot.frozenFeedSeqByBatch[batchId] = frozenSeq
    if (!record.snapshot.sealedBallots[batchId]) {
      record.snapshot.sealedBallots[batchId] = {
        batchId,
        phase: legal.phase,
        stepSeq: record.snapshot.stepSeq,
        revealMode: legal.ballotBox.revealMode,
        requiredVoters: [...legal.ballotBox.requiredVoters],
        submissions: {},
        revealed: false,
      }
    }
    this.store.saveSnapshot(record.snapshot)
    return frozenSeq
  }

  // design: avalon#d.cartridge-decoupling
  createMatch<TState, TAction>(
    module: GameModule<TState, TAction>,
    config: MatchConfig,
  ): PersistedMatchSnapshot<TState> {
    const setupRes = module.setup(config)
    const now = new Date().toISOString()
    const roleMatrix = {
      ...setupRes.roleMatrix,
      ...(config.humanSeatId !== undefined ? { humanSeatId: config.humanSeatId } : {}),
      allowPrivateThoughtToHumanUi: false as const,
    }

    const snapshot: PersistedMatchSnapshot<TState> = {
      matchId: config.matchId,
      moduleId: module.id,
      seed: config.seed,
      participants: [...config.participants],
      lifecycleStatus: 'ACTIVE',
      phase: setupRes.phase,
      stepSeq: 1,
      lastCommittedSeq: 0,
      state: setupRes.state,
      roleMatrix,
      committedKeys: [],
      sealedBallots: {},
      frozenFeedSeqByBatch: {},
      windowFallbackTable: 0,
      windowFallbackBySeat: {},
      auditFallbackTotal: 0,
      techResumeCount: 0,
      victory: null,
      updatedAt: now,
    }

    const record: MatchRecord<TState> = {
      snapshot,
      events: [],
      audits: [],
    }
    this.matches.set(config.matchId, record as MatchRecord)

    this.commitNewEvents(record as MatchRecord, setupRes.initialEvents)

    const legal = module.getLegalActions(snapshot.state)
    this.ensureFrozenBatchSnapshot(record as MatchRecord, legal)

    this.recordAudit(record as MatchRecord, {
      kind: 'match_created',
      phase: snapshot.phase,
      stepSeq: snapshot.stepSeq,
      actorId: 'engine',
      publicOutput: { moduleId: module.id, participants: config.participants.length },
    })

    this.store.saveSnapshot(snapshot)
    return structuredClone(snapshot)
  }

  // design: avalon#vr.e8-refresh
  loadMatch<TState>(matchId: string): PersistedMatchSnapshot<TState> | null {
    const loaded = this.store.loadMatch<TState>(matchId)
    if (!loaded.snapshot) return null
    const record: MatchRecord<TState> = {
      snapshot: loaded.snapshot,
      events: loaded.events,
      audits: loaded.audits,
    }
    this.matches.set(matchId, record as MatchRecord)
    return structuredClone(loaded.snapshot)
  }

  getSnapshot<TState>(matchId: string): PersistedMatchSnapshot<TState> {
    const rec = this.getMatchOrThrow<TState>(matchId)
    return structuredClone(rec.snapshot)
  }

  getAuditLog(matchId: string): AuditEntry[] {
    const rec = this.getMatchOrThrow(matchId)
    return structuredClone(rec.audits)
  }

  getScopedFeed(matchId: string, recipientId: RecipientId, module?: GameModule<any, any>): ScopedFeed {
    const rec = this.getMatchOrThrow(matchId)
    let maxSeq: number | undefined
    if (module) {
      const legal = module.getLegalActions(rec.snapshot.state)
      maxSeq = this.ensureFrozenBatchSnapshot(rec, legal)
    } else {
      // Fallback: check any active unrevealed sealed ballot for the current phase
      for (const box of Object.values(rec.snapshot.sealedBallots)) {
        if (!box.revealed && box.phase === rec.snapshot.phase) {
          maxSeq = rec.snapshot.frozenFeedSeqByBatch[box.batchId]
          break
        }
      }
    }
    return this.filter.projectEvents(
      rec.events,
      recipientId,
      rec.snapshot.roleMatrix,
      rec.snapshot.phase,
      maxSeq,
    )
  }

  getActorView<TState, TAction>(
    matchId: string,
    module: GameModule<TState, TAction>,
    actorId: ActorId,
  ): {
    scopedFeed: ScopedFeed
    visibilitySlice: ModuleVisibilitySlice
  } {
    const rec = this.getMatchOrThrow<TState>(matchId)
    const legal = module.getLegalActions(rec.snapshot.state, actorId)
    const frozenSeq = this.ensureFrozenBatchSnapshot(rec as MatchRecord, legal)
    const scopedFeed = this.filter.projectEvents(
      rec.events,
      actorId,
      rec.snapshot.roleMatrix,
      rec.snapshot.phase,
      frozenSeq,
    )
    const rawSlice = module.getVisibility(rec.snapshot.state, actorId)
    const isTerminal = rec.snapshot.roleMatrix.terminalPhases.includes(rec.snapshot.phase)

    // Engine-level GM blindness guard (inv.gm-blind)
    // design: avalon#inv.gm-blind
    const visibilitySlice: ModuleVisibilitySlice = {
      actorId: rawSlice.actorId,
      phase: rawSlice.phase,
      publicSummary: sanitizePayload(rawSlice.publicSummary),
      ...(actorId === 'gm' && !isTerminal
        ? {}
        : rawSlice.privateInfo !== undefined
          ? { privateInfo: sanitizePayload(rawSlice.privateInfo) }
          : {}),
    }

    return { scopedFeed, visibilitySlice }
  }

  // design: avalon#c.scope-mvp
  getUiHumanView<TState, TAction>(
    matchId: string,
    module: GameModule<TState, TAction>,
  ): {
    snapshot: Omit<PersistedMatchSnapshot<unknown>, 'state' | 'committedKeys' | 'sealedBallots'>
    scopedFeed: ScopedFeed
    visibilitySlice: ModuleVisibilitySlice
    legalActions: LegalActionSpec
  } {
    const rec = this.getMatchOrThrow<TState>(matchId)
    const scopedFeed = this.getScopedFeed(matchId, 'ui_human', module)
    const humanSeatId = rec.snapshot.roleMatrix.humanSeatId
    const rawSlice = module.getVisibility(rec.snapshot.state, humanSeatId ?? 'gm')
    const isTerminal = rec.snapshot.roleMatrix.terminalPhases.includes(rec.snapshot.phase)

    const visibilitySlice: ModuleVisibilitySlice = {
      actorId: humanSeatId ?? 'gm',
      phase: rawSlice.phase,
      publicSummary: sanitizePayload(rawSlice.publicSummary),
      ...(humanSeatId || isTerminal
        ? rawSlice.privateInfo !== undefined
          ? { privateInfo: sanitizePayload(rawSlice.privateInfo) }
          : {}
        : {}),
    }

    const legalActions = module.getLegalActions(rec.snapshot.state, humanSeatId)
    const {
      state: _omittedState,
      committedKeys: _omittedKeys,
      sealedBallots: _omittedBallots,
      roleMatrix: rawRoleMatrix,
      ...safeMeta
    } = rec.snapshot

    // Do not leak other seats' roles via snapshot.roleMatrix before terminal phase
    // design: avalon#inv.zero-leak
    const safeRoleMatrix = {
      seatRoles: isTerminal
        ? { ...rawRoleMatrix.seatRoles }
        : humanSeatId && rawRoleMatrix.seatRoles[humanSeatId]
          ? { [humanSeatId]: rawRoleMatrix.seatRoles[humanSeatId] }
          : {},
      ...(rawRoleMatrix.humanSeatId !== undefined ? { humanSeatId: rawRoleMatrix.humanSeatId } : {}),
      terminalPhases: [...rawRoleMatrix.terminalPhases],
      allowPrivateThoughtToHumanUi: false as const,
    }

    return {
      snapshot: structuredClone({ ...safeMeta, roleMatrix: safeRoleMatrix }),
      scopedFeed,
      visibilitySlice,
      legalActions,
    }
  }

  // design: avalon#inv.blind-ballot-box
  readBallotBox(matchId: string, batchId: string, requesterId: RecipientId): ReadBallotBoxResult {
    const rec = this.getMatchOrThrow(matchId)
    const box = rec.snapshot.sealedBallots[batchId]
    const res = this.filter.readBallotBox(box, requesterId)
    if (!res.ok) {
      this.recordAudit(rec, {
        kind: 'ballot_sealed_read_denied',
        phase: rec.snapshot.phase,
        stepSeq: rec.snapshot.stepSeq,
        actorId: requesterId === 'ui_human' ? 'engine' : requesterId,
        error: res.error,
      })
    }
    return res
  }

  private applyCommittedSuccess<TState, TAction>(
    rec: MatchRecord<TState>,
    module: GameModule<TState, TAction>,
    actorId: ActorId,
    idempotencyStr: string,
    applyResult: Extract<ReturnType<GameModule<TState, TAction>['applyAction']>, { ok: true }>,
    extraEvents: NewGameEvent[] = [],
  ): { committedEvents: GameEvent[]; victory: VictoryResult | null } {
    const prevPhase = rec.snapshot.phase
    rec.snapshot.committedKeys.push(idempotencyStr)

    if (applyResult.sealedBallotSubmission) {
      const sb = applyResult.sealedBallotSubmission
      const existing: SealedBallotRecord = rec.snapshot.sealedBallots[sb.batchId] ?? {
        batchId: sb.batchId,
        phase: prevPhase,
        stepSeq: rec.snapshot.stepSeq,
        revealMode: sb.revealMode,
        requiredVoters: [...sb.requiredVoters],
        submissions: {},
        revealed: false,
      }
      existing.submissions[sb.voterId] = sb.choice
      if (sb.isComplete) {
        existing.revealed = true
        existing.revealedAtSeq = rec.snapshot.lastCommittedSeq + applyResult.events.length + extraEvents.length
        if (sb.aggregateCounts) {
          existing.aggregateCounts = { ...sb.aggregateCounts }
        }
      }
      rec.snapshot.sealedBallots[sb.batchId] = existing
    }

    if (applyResult.roleMatrixUpdate) {
      rec.snapshot.roleMatrix = {
        ...rec.snapshot.roleMatrix,
        ...applyResult.roleMatrixUpdate,
        allowPrivateThoughtToHumanUi: false,
      }
    }

    const eventsToCommit: NewGameEvent[] = [...extraEvents, ...applyResult.events]
    if (applyResult.sealedBallotSubmission?.isComplete && applyResult.sealedBallotSubmission.revealEvents) {
      eventsToCommit.push(...applyResult.sealedBallotSubmission.revealEvents)
    }

    const committedEvents = this.commitNewEvents(rec as MatchRecord, eventsToCommit)

    rec.snapshot.state = applyResult.nextState
    rec.snapshot.phase = applyResult.nextPhase
    if (applyResult.stepAdvanced) {
      rec.snapshot.stepSeq += 1
    }

    const nextLegal = module.getLegalActions(rec.snapshot.state)
    this.ensureFrozenBatchSnapshot(rec as MatchRecord, nextLegal)

    const victory = module.checkVictory(rec.snapshot.state)
    if (victory) {
      rec.snapshot.victory = victory
      if (victory.outcome === 'completed') {
        rec.snapshot.lifecycleStatus = 'COMPLETED'
      } else {
        rec.snapshot.lifecycleStatus = 'ABORTED_TECH_ERROR'
      }
    }

    if (prevPhase !== rec.snapshot.phase) {
      this.recordAudit(rec as MatchRecord, {
        kind: 'state_transition',
        phase: prevPhase,
        nextPhase: rec.snapshot.phase,
        stepSeq: rec.snapshot.stepSeq,
        actorId,
      })
    }

    this.store.saveSnapshot(rec.snapshot)
    return { committedEvents, victory }
  }

  // design: avalon#vr.e8-refresh
  submitHumanAction<TState, TAction>(
    matchId: string,
    module: GameModule<TState, TAction>,
    submission: SubmittedAction<TAction> & { clientRequestId?: string },
  ): SubmitActionResult<TState> {
    const rec = this.getMatchOrThrow<TState>(matchId)

    if (rec.snapshot.lifecycleStatus === 'COMPLETED' || rec.snapshot.lifecycleStatus === 'ABORTED_TECH_ERROR') {
      return {
        ok: false,
        error: { code: 'ERR_MATCH_TERMINAL', message: 'Match has already ended.' },
      }
    }
    if (rec.snapshot.lifecycleStatus === 'PAUSED_TECH_ERROR') {
      return {
        ok: false,
        error: { code: 'ERR_MATCH_PAUSED', message: 'Match is paused due to technical error; resume or abort first.' },
      }
    }
    if (this.inFlightLocks.has(matchId)) {
      return {
        ok: false,
        error: { code: 'ERR_TURN_IN_FLIGHT', message: 'Another turn is currently executing for this match.' },
      }
    }

    const idempotencyKey: IdempotencyKey = {
      matchId,
      phase: rec.snapshot.phase,
      stepSeq: rec.snapshot.stepSeq,
      seatId: submission.actorId,
      ...(submission.clientRequestId !== undefined ? { clientRequestId: submission.clientRequestId } : {}),
    }
    const keyStr = makeIdempotencyString(idempotencyKey)

    if (rec.snapshot.committedKeys.includes(keyStr)) {
      const err: EngineError = {
        code: 'ERR_DUPLICATE_SUBMISSION',
        message: `Duplicate submission rejected for ${keyStr}.`,
      }
      this.recordAudit(rec as MatchRecord, {
        kind: 'duplicate_submission_denied',
        phase: rec.snapshot.phase,
        stepSeq: rec.snapshot.stepSeq,
        actorId: submission.actorId,
        error: err,
      })
      return { ok: false, error: err }
    }

    this.inFlightLocks.add(matchId)
    try {
      const legal = module.getLegalActions(rec.snapshot.state, submission.actorId)
      if (!legal.expectedActors.includes(submission.actorId)) {
        const err: EngineError = {
          code: 'ERR_NOT_EXPECTED_ACTOR',
          message: `Actor '${submission.actorId}' is not expected in phase '${rec.snapshot.phase}'.`,
        }
        this.recordAudit(rec as MatchRecord, {
          kind: 'validation_rejected',
          phase: rec.snapshot.phase,
          stepSeq: rec.snapshot.stepSeq,
          actorId: submission.actorId,
          error: err,
        })
        return { ok: false, error: err }
      }

      const truncated = truncatePublicSpeech(submission.publicSpeech, this.publicSpeechMaxChars)
      const normalizedSubmission: SubmittedAction<TAction> = {
        actorId: submission.actorId,
        action: submission.action,
        ...(submission.publicSpeech !== undefined ? { publicSpeech: truncated.text } : {}),
      }

      const applyRes = module.applyAction(rec.snapshot.state, normalizedSubmission, idempotencyKey)
      if (!applyRes.ok) {
        // Human invalid action: reject cleanly and allow resubmit without consuming idempotency lock!
        // design: avalon#vr.e1-proposal
        this.recordAudit(rec as MatchRecord, {
          kind: 'validation_rejected',
          phase: rec.snapshot.phase,
          stepSeq: rec.snapshot.stepSeq,
          actorId: submission.actorId,
          error: applyRes.error,
        })
        return { ok: false, error: applyRes.error }
      }

      const actionPhase = rec.snapshot.phase
      const actionStepSeq = rec.snapshot.stepSeq
      const { committedEvents, victory } = this.applyCommittedSuccess(
        rec,
        module,
        submission.actorId,
        keyStr,
        applyRes,
      )

      this.recordAudit(rec as MatchRecord, {
        kind: 'human_turn',
        phase: actionPhase,
        ...(rec.snapshot.phase !== actionPhase ? { nextPhase: rec.snapshot.phase } : {}),
        stepSeq: actionStepSeq,
        actorId: submission.actorId,
        ...(submission.publicSpeech !== undefined ? { publicOutput: { publicSpeech: truncated.text } } : {}),
      })

      return {
        ok: true,
        snapshot: structuredClone(rec.snapshot),
        committedEvents,
        victory,
      }
    } finally {
      this.inFlightLocks.delete(matchId)
    }
  }

  private async invokeWithTimeout(
    driver: AgentTurnDriver,
    request: Parameters<AgentTurnDriver['runTurn']>[0],
    timeoutMs: number,
  ): Promise<AgentTurnResult> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error(`ERR_AGENT_TIMEOUT: exceeded ${timeoutMs}ms`))
      }, timeoutMs)
    })
    try {
      return await Promise.race([driver.runTurn(request, controller.signal), timeoutPromise])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private handleAiExhaustion<TState, TAction>(
    rec: MatchRecord<TState>,
    module: GameModule<TState, TAction>,
    actorId: ActorId,
    legal: LegalActionSpec,
    idempotencyKey: IdempotencyKey,
    keyStr: string,
    reason: 'schema' | 'timeout' | 'illegal_action',
    lastError: EngineError,
    inputSnapshot: ScopedFeed,
    totalDurationMs: number,
    totalUsage: { inputTokens: number; outputTokens: number },
  ): AiTurnStepResult<TState> {
    const seatKey: SeatId = actorId
    const nextSeatCount = (rec.snapshot.windowFallbackBySeat[seatKey] ?? 0) + 1
    const nextTableCount = rec.snapshot.windowFallbackTable + 1
    const policy = legal.retryExhaustedPolicy ?? 'fallback'

    // Check E9 pause/abort thresholds BEFORE committing a failed step!
    // design: avalon#vr.e9-degraded-abort
    const shouldTriggerE9 =
      policy === 'pause_tech_error' ||
      nextSeatCount >= this.seatWindowFallbackLimit ||
      nextTableCount >= this.tableWindowFallbackLimit

    if (shouldTriggerE9) {
      rec.snapshot.auditFallbackTotal += 1
      const triggerReason = `${lastError.code}: ${lastError.message} (policy=${policy}, seatFallback=${nextSeatCount}, tableFallback=${nextTableCount})`

      if (rec.snapshot.techResumeCount >= this.maxTechResumes) {
        rec.snapshot.lifecycleStatus = 'ABORTED_TECH_ERROR'
        rec.snapshot.victory = {
          winner: 'none',
          reason: triggerReason,
          outcome: 'aborted_technical',
        }
        rec.snapshot.pausedContext = undefined
        this.recordAudit(rec as MatchRecord, {
          kind: 'tech_aborted',
          phase: rec.snapshot.phase,
          nextPhase: 'ABORTED_TECH_ERROR',
          stepSeq: rec.snapshot.stepSeq,
          actorId,
          durationMs: totalDurationMs,
          usage: {
            inputTokens: totalUsage.inputTokens,
            outputTokens: totalUsage.outputTokens,
            totalTokens: totalUsage.inputTokens + totalUsage.outputTokens,
          },
          inputSnapshot,
          error: lastError,
        })
        this.store.saveSnapshot(rec.snapshot)
        return {
          ok: false,
          pausedOrAborted: 'ABORTED_TECH_ERROR',
          error: lastError,
          snapshot: structuredClone(rec.snapshot),
        }
      }

      rec.snapshot.lifecycleStatus = 'PAUSED_TECH_ERROR'
      rec.snapshot.pausedContext = {
        suspendedPhase: rec.snapshot.phase,
        suspendedStepSeq: rec.snapshot.stepSeq,
        failedActorId: actorId,
        lastCommittedSeq: rec.snapshot.lastCommittedSeq,
        triggerReason,
      }
      this.recordAudit(rec as MatchRecord, {
        kind: 'tech_paused',
        phase: rec.snapshot.phase,
        nextPhase: 'PAUSED_TECH_ERROR',
        stepSeq: rec.snapshot.stepSeq,
        actorId,
        durationMs: totalDurationMs,
        usage: {
          inputTokens: totalUsage.inputTokens,
          outputTokens: totalUsage.outputTokens,
          totalTokens: totalUsage.inputTokens + totalUsage.outputTokens,
        },
        inputSnapshot,
        error: lastError,
      })
      this.store.saveSnapshot(rec.snapshot)
      return {
        ok: false,
        pausedOrAborted: 'PAUSED_TECH_ERROR',
        error: lastError,
        snapshot: structuredClone(rec.snapshot),
      }
    }

    // Otherwise execute deterministic fallback via GameModule
    const fallback = module.buildFallbackAction?.(
      rec.snapshot.state,
      actorId,
      rec.snapshot.seed,
      rec.snapshot.stepSeq,
      reason,
    )
    if (!fallback) {
      rec.snapshot.auditFallbackTotal += 1
      rec.snapshot.lifecycleStatus = 'PAUSED_TECH_ERROR'
      rec.snapshot.pausedContext = {
        suspendedPhase: rec.snapshot.phase,
        suspendedStepSeq: rec.snapshot.stepSeq,
        failedActorId: actorId,
        lastCommittedSeq: rec.snapshot.lastCommittedSeq,
        triggerReason: 'NO_FALLBACK_AVAILABLE',
      }
      this.store.saveSnapshot(rec.snapshot)
      return {
        ok: false,
        pausedOrAborted: 'PAUSED_TECH_ERROR',
        error: lastError,
        snapshot: structuredClone(rec.snapshot),
      }
    }

    const truncated = truncatePublicSpeech(fallback.publicSpeech, this.publicSpeechMaxChars)
    const applyRes = module.applyAction(
      rec.snapshot.state,
      {
        actorId,
        action: fallback.action,
        isFallback: true,
        ...(fallback.publicSpeech !== undefined ? { publicSpeech: truncated.text } : {}),
      },
      idempotencyKey,
    )
    if (!applyRes.ok) {
      return {
        ok: false,
        error: applyRes.error,
        snapshot: structuredClone(rec.snapshot),
      }
    }

    rec.snapshot.windowFallbackBySeat[seatKey] = nextSeatCount
    rec.snapshot.windowFallbackTable = nextTableCount
    rec.snapshot.auditFallbackTotal += 1

    const fallbackAuditEvent: NewGameEvent = {
      type: reason === 'timeout' ? 'agent_timeout_fallback' : 'agent_fallback',
      phase: rec.snapshot.phase,
      stepSeq: rec.snapshot.stepSeq,
      actorId,
      payload: {
        reason,
        errorCode: lastError.code,
      },
      visibility: { kind: 'internal_audit' },
    }

    const actionPhase = rec.snapshot.phase
    const actionStepSeq = rec.snapshot.stepSeq
    const { committedEvents, victory } = this.applyCommittedSuccess(
      rec,
      module,
      actorId,
      keyStr,
      applyRes,
      [fallbackAuditEvent],
    )

    this.recordAudit(rec as MatchRecord, {
      kind: reason === 'timeout' ? 'agent_timeout_fallback' : 'fallback_applied',
      phase: actionPhase,
      ...(rec.snapshot.phase !== actionPhase ? { nextPhase: rec.snapshot.phase } : {}),
      stepSeq: actionStepSeq,
      actorId,
      durationMs: totalDurationMs,
      usage: {
        inputTokens: totalUsage.inputTokens,
        outputTokens: totalUsage.outputTokens,
        totalTokens: totalUsage.inputTokens + totalUsage.outputTokens,
      },
      inputSnapshot,
      ...(fallback.publicSpeech !== undefined ? { publicOutput: { publicSpeech: truncated.text } } : {}),
      error: lastError,
    })

    return {
      ok: true,
      usedFallback: true,
      snapshot: structuredClone(rec.snapshot),
      committedEvents,
      victory,
    }
  }

  /**
   * Executes a single AI actor's turn with strict scoped visibility, sealed-ballot
   * frozen snapshots, bounded E1-E7 retries, and E9 pause/abort handling.
   */
  async runAiTurn<TState, TAction>(
    matchId: string,
    module: GameModule<TState, TAction>,
    actorId: ActorId,
    driver: AgentTurnDriver,
    options?: { timeoutMs?: number },
  ): Promise<AiTurnStepResult<TState>> {
    const rec = this.getMatchOrThrow<TState>(matchId)

    if (rec.snapshot.lifecycleStatus === 'COMPLETED' || rec.snapshot.lifecycleStatus === 'ABORTED_TECH_ERROR') {
      return {
        ok: false,
        error: { code: 'ERR_MATCH_TERMINAL', message: 'Match has already ended.' },
        snapshot: structuredClone(rec.snapshot),
      }
    }
    if (rec.snapshot.lifecycleStatus === 'PAUSED_TECH_ERROR') {
      return {
        ok: false,
        pausedOrAborted: 'PAUSED_TECH_ERROR',
        error: { code: 'ERR_MATCH_PAUSED', message: 'Match is paused due to technical error.' },
        snapshot: structuredClone(rec.snapshot),
      }
    }
    if (this.inFlightLocks.has(matchId)) {
      return {
        ok: false,
        error: { code: 'ERR_TURN_IN_FLIGHT', message: 'Another turn is currently executing for this match.' },
        snapshot: structuredClone(rec.snapshot),
      }
    }

    const idempotencyKey: IdempotencyKey = {
      matchId,
      phase: rec.snapshot.phase,
      stepSeq: rec.snapshot.stepSeq,
      seatId: actorId,
    }
    const keyStr = makeIdempotencyString(idempotencyKey)
    if (rec.snapshot.committedKeys.includes(keyStr)) {
      const err: EngineError = {
        code: 'ERR_DUPLICATE_SUBMISSION',
        message: `Duplicate AI submission rejected for ${keyStr}.`,
      }
      this.recordAudit(rec as MatchRecord, {
        kind: 'duplicate_submission_denied',
        phase: rec.snapshot.phase,
        stepSeq: rec.snapshot.stepSeq,
        actorId,
        error: err,
      })
      return { ok: false, error: err, snapshot: structuredClone(rec.snapshot) }
    }

    this.inFlightLocks.add(matchId)
    try {
      const legal = module.getLegalActions(rec.snapshot.state, actorId)
      if (!legal.expectedActors.includes(actorId)) {
        return {
          ok: false,
          error: {
            code: 'ERR_NOT_EXPECTED_ACTOR',
            message: `Actor '${actorId}' is not expected in phase '${rec.snapshot.phase}'.`,
          },
          snapshot: structuredClone(rec.snapshot),
        }
      }

      const { scopedFeed, visibilitySlice } = this.getActorView(matchId, module, actorId)
      const timeoutMs = options?.timeoutMs ?? this.defaultAgentTimeoutMs

      let attempt = 0
      let timeoutRetriesUsed = 0
      let schemaRetriesUsed = 0
      let illegalRetriesUsed = 0
      let lastRetryError: EngineError | undefined
      let lastFailureCategory: 'schema' | 'timeout' | 'illegal_action' = 'schema'
      let totalDurationMs = 0
      const totalUsage = { inputTokens: 0, outputTokens: 0 }

      while (true) {
        attempt += 1
        const promptBundle = module.buildPrompts(
          rec.snapshot.state,
          actorId,
          scopedFeed,
          visibilitySlice,
          lastRetryError,
        )

        let turnResult: AgentTurnResult
        const t0 = performance.now()
        try {
          turnResult = await this.invokeWithTimeout(
            driver,
            {
              matchId,
              sessionId: `${matchId}:${actorId}`,
              actorId,
              phase: rec.snapshot.phase,
              stepSeq: rec.snapshot.stepSeq,
              attempt,
              ...(promptBundle.systemPrompt !== undefined ? { systemPrompt: promptBundle.systemPrompt } : {}),
              userPrompt: promptBundle.userPrompt,
              scopedFeed,
              visibilitySlice,
              timeoutMs,
            },
            timeoutMs,
          )
          totalDurationMs += turnResult.durationMs || Math.round(performance.now() - t0)
          if (turnResult.usage) {
            totalUsage.inputTokens += turnResult.usage.inputTokens
            totalUsage.outputTokens += turnResult.usage.outputTokens
          }
        } catch (err) {
          totalDurationMs += Math.round(performance.now() - t0)
          const code = classifyDriverErrorCode(err)
          const msg = redactSecretsInText(err instanceof Error ? err.message : String(err), this.secretsToRedact)
          lastRetryError = { code, message: msg, retryableForAi: true }
          lastFailureCategory = 'timeout'
          if (timeoutRetriesUsed < this.maxTimeoutRetries) {
            timeoutRetriesUsed += 1
            if (this.retryBackoffMs > 0) {
              await new Promise((r) => setTimeout(r, this.retryBackoffMs * timeoutRetriesUsed))
            }
            continue
          }
          return this.handleAiExhaustion(
            rec,
            module,
            actorId,
            legal,
            idempotencyKey,
            keyStr,
            'timeout',
            lastRetryError,
            scopedFeed,
            totalDurationMs,
            totalUsage,
          )
        }

        const parsed = parseAndValidateEnvelope(turnResult.rawText, turnResult.envelope)
        if (!parsed.ok) {
          lastRetryError = parsed.error
          lastFailureCategory = 'schema'
          if (schemaRetriesUsed < this.maxSchemaRetries) {
            schemaRetriesUsed += 1
            continue
          }
          return this.handleAiExhaustion(
            rec,
            module,
            actorId,
            legal,
            idempotencyKey,
            keyStr,
            'schema',
            lastRetryError,
            scopedFeed,
            totalDurationMs,
            totalUsage,
          )
        }

        const envelope = parsed.envelope
        const truncated = truncatePublicSpeech(envelope.publicSpeech, this.publicSpeechMaxChars)
        const applyRes = module.applyAction(
          rec.snapshot.state,
          {
            actorId,
            action: envelope.action as TAction,
            ...(envelope.publicSpeech !== undefined ? { publicSpeech: truncated.text } : {}),
          },
          idempotencyKey,
        )

        if (!applyRes.ok) {
          lastRetryError = applyRes.error
          lastFailureCategory = 'illegal_action'
          // E2: ERR_GOOD_CANNOT_FAIL retries at most 1 time; E1/E7 retry at most 2 times
          const maxForThisError =
            applyRes.error.code === 'ERR_GOOD_CANNOT_FAIL'
              ? this.maxIllegalActionRetries
              : (legal.maxInvalidActionRetries ?? this.maxSchemaRetries)

          if (illegalRetriesUsed < maxForThisError) {
            illegalRetriesUsed += 1
            continue
          }
          return this.handleAiExhaustion(
            rec,
            module,
            actorId,
            legal,
            idempotencyKey,
            keyStr,
            lastFailureCategory,
            lastRetryError,
            scopedFeed,
            totalDurationMs,
            totalUsage,
          )
        }

        // Persist privateThought ONLY in internal_audit event + AuditEntry (never projected!)
        // design: avalon#inv.zero-leak
        const thoughtAuditEvent: NewGameEvent = {
          type: 'agent_private_thought',
          phase: rec.snapshot.phase,
          stepSeq: rec.snapshot.stepSeq,
          actorId,
          payload: {
            privateThought: envelope.privateThought,
            attempt,
          },
          visibility: { kind: 'internal_audit' },
        }

        const actionPhase = rec.snapshot.phase
        const actionStepSeq = rec.snapshot.stepSeq
        const { committedEvents, victory } = this.applyCommittedSuccess(
          rec,
          module,
          actorId,
          keyStr,
          applyRes,
          [thoughtAuditEvent],
        )

        this.recordAudit(rec as MatchRecord, {
          kind: 'agent_turn',
          phase: actionPhase,
          ...(rec.snapshot.phase !== actionPhase ? { nextPhase: rec.snapshot.phase } : {}),
          stepSeq: actionStepSeq,
          actorId,
          durationMs: totalDurationMs,
          usage: {
            inputTokens: totalUsage.inputTokens,
            outputTokens: totalUsage.outputTokens,
            totalTokens: totalUsage.inputTokens + totalUsage.outputTokens,
          },
          inputSnapshot: scopedFeed,
          ...(envelope.publicSpeech !== undefined ? { publicOutput: { publicSpeech: truncated.text } } : {}),
          privateThought: envelope.privateThought,
        })

        return {
          ok: true,
          usedFallback: false,
          snapshot: structuredClone(rec.snapshot),
          committedEvents,
          victory,
        }
      }
    } finally {
      this.inFlightLocks.delete(matchId)
    }
  }

  // design: avalon#vr.e9-degraded-abort
  resumeFromTechError<TState>(
    matchId: string,
    decision: 'retry' | 'abort',
  ): { ok: true; snapshot: PersistedMatchSnapshot<TState> } | { ok: false; error: EngineError } {
    const rec = this.getMatchOrThrow<TState>(matchId)
    if (rec.snapshot.lifecycleStatus !== 'PAUSED_TECH_ERROR' || !rec.snapshot.pausedContext) {
      return {
        ok: false,
        error: { code: 'ERR_NOT_PAUSED', message: 'Match is not in PAUSED_TECH_ERROR state.' },
      }
    }

    const paused = rec.snapshot.pausedContext

    if (decision === 'abort' || rec.snapshot.techResumeCount >= this.maxTechResumes) {
      rec.snapshot.lifecycleStatus = 'ABORTED_TECH_ERROR'
      rec.snapshot.victory = {
        winner: 'none',
        reason: decision === 'abort' ? 'aborted_by_user' : 'ERR_TECH_RESUME_EXHAUSTED',
        outcome: 'aborted_technical',
      }
      rec.snapshot.pausedContext = undefined
      this.recordAudit(rec as MatchRecord, {
        kind: 'tech_aborted',
        phase: paused.suspendedPhase,
        nextPhase: 'ABORTED_TECH_ERROR',
        stepSeq: paused.suspendedStepSeq,
        actorId: paused.failedActorId,
      })
      this.store.saveSnapshot(rec.snapshot)
      return { ok: true, snapshot: structuredClone(rec.snapshot) }
    }

    rec.snapshot.techResumeCount += 1
    rec.snapshot.windowFallbackTable = 0
    rec.snapshot.windowFallbackBySeat = {}
    rec.snapshot.phase = paused.suspendedPhase
    rec.snapshot.stepSeq = paused.suspendedStepSeq
    rec.snapshot.lifecycleStatus = 'ACTIVE'
    rec.snapshot.pausedContext = undefined

    this.recordAudit(rec as MatchRecord, {
      kind: 'tech_resumed',
      phase: 'PAUSED_TECH_ERROR',
      nextPhase: rec.snapshot.phase,
      stepSeq: rec.snapshot.stepSeq,
      actorId: paused.failedActorId,
    })
    this.store.saveSnapshot(rec.snapshot)
    return { ok: true, snapshot: structuredClone(rec.snapshot) }
  }
}
