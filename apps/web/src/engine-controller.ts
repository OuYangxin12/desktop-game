/**
 * Production Avalon controller backed by `GameEngine` + `AvalonGameModule` +
 * `DshAgentRuntime` (design `r.local-web-play`, `r.model-config`, `vr.e8-refresh`,
 * `vr.e9-degraded-abort`, `inv.zero-leak`).
 *
 * Every view returned to the HTTP/SSE layer passes through `getAvalonUiView`,
 * guaranteeing zero `privateThought`, zero pre-terminal role leaks, and zero
 * credential exposure.
 *
 * @module @avalon/web/engine-controller
 */

// design: avalon#r.local-web-play
// design: avalon#vr.e8-refresh
// design: avalon#vr.e9-degraded-abort
// design: avalon#inv.zero-leak

import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  DshAgentRuntime,
  SEAT_OR_GM,
  createAgentTurnDriver,
  type AgentRoleBinding,
  type SeatOrGm,
} from '../../../packages/agent-runtime/src/index.ts'
import { GameEngine, type AgentTurnDriver } from '../../../packages/engine/src/index.ts'
import {
  AVALON_AI_PERSONAS,
  AvalonGameModule,
  getAvalonUiView,
  type AvalonAction,
  type AvalonSeatId,
  type AvalonState,
  type AvalonUiView,
} from '../../../packages/games/avalon/src/index.ts'
import type { ModelConfigService } from './model-config.ts'
import { readJson, writeJsonAtomic } from './storage.ts'
import type {
  ActionOutcome,
  AvalonRole,
  BallotView,
  CreateMatchInput,
  FeedEntry,
  GameController,
  HumanSubmission,
  MatchPhase,
  MatchStatus,
  MatchView,
  SeatView,
  TerminalView,
} from './types.ts'

const ROLE_LABELS: Record<AvalonRole, string> = {
  merlin: '梅林',
  loyal_servant: '忠臣',
  assassin: '刺客',
  minion: '爪牙',
}

interface MatchClientMeta {
  committedClientKeys: string[]
}

interface MatchRuntimeHandle {
  driver: AgentTurnDriver
  close(): Promise<void>
}

export interface EngineAvalonControllerOptions {
  dataDir: string
  modelConfig: ModelConfigService
  nodeBinDir?: string
  defaultAgentTimeoutMs?: number
  retryBackoffMs?: number
  /** Optional driver factory override for unit tests; production uses DshAgentRuntime. */
  driverFactory?: (matchId: string) => Promise<MatchRuntimeHandle>
}

function defaultRoleBindings(bootId: string): AgentRoleBinding[] {
  return SEAT_OR_GM.map((role: SeatOrGm) => {
    if (role === 'gm') {
      return {
        role: 'gm',
        sessionId: `gm-${bootId}`,
        systemPrompt:
          '你是 5 人极简阿瓦隆的盲态主持人（GM）。终局前你不知道任何玩家的真实身份，仅按引擎公开状态播报并输出合法 JSON。',
      }
    }
    const persona = AVALON_AI_PERSONAS[role]
    return {
      role,
      sessionId: `${role}-${bootId}`,
      systemPrompt: persona.stylePrompt,
    }
  })
}

function normalizeWebAction(
  action: Record<string, unknown>,
  publicSpeech?: string,
): { action: AvalonAction; publicSpeech?: string } {
  const type = action.type
  if (type === 'speak' || type === 'advise') {
    const textFromAction = typeof action.text === 'string' ? action.text : undefined
    const speech = publicSpeech ?? textFromAction
    return {
      action: { type: 'speak_only' },
      ...(speech !== undefined ? { publicSpeech: speech } : {}),
    }
  }
  return {
    action: action as unknown as AvalonAction,
    ...(publicSpeech !== undefined ? { publicSpeech } : {}),
  }
}

function mapUiToMatchView(ui: AvalonUiView, updatedAt: string): MatchView {
  const phase: MatchPhase =
    ui.lifecycleStatus === 'PAUSED_TECH_ERROR'
      ? 'PAUSED_TECH_ERROR'
      : ui.lifecycleStatus === 'ABORTED_TECH_ERROR'
        ? 'ABORTED_TECH_ERROR'
        : ui.phase

  const humanWaiting =
    ui.lifecycleStatus === 'ACTIVE' &&
    ui.legalActions.expectedActors.includes(ui.humanPlayer.seatId)

  const status: MatchStatus =
    ui.lifecycleStatus === 'PAUSED_TECH_ERROR'
      ? 'PAUSED_TECH_ERROR'
      : ui.lifecycleStatus === 'ABORTED_TECH_ERROR'
        ? 'ABORTED_TECH_ERROR'
        : ui.lifecycleStatus === 'COMPLETED' || ui.phase === 'GAME_OVER'
          ? 'COMPLETED'
          : humanWaiting
            ? 'AWAITING_HUMAN'
            : 'AI_THINKING'

  const missionResults: Array<'success' | 'fail' | null> = [0, 1, 2, 3, 4].map((idx) => {
    const rec = ui.roundHistory[idx]
    if (!rec) return null
    return rec.winner === 'blue' ? 'success' : 'fail'
  })

  // Only show revealed team votes when not inside a fresh sealed TEAM_VOTE
  const showLastVote =
    ui.phase === 'MISSION_EXECUTION' ||
    (ui.phase === 'TEAM_PROPOSAL' && ui.rejectStreak > 0) ||
    ui.phase === 'ASSASSINATION' ||
    ui.phase === 'GAME_OVER'

  const seats: SeatView[] = ui.seats.map((seat) => ({
    seatId: seat.seatId,
    displayName: seat.displayName,
    isHuman: seat.isHuman,
    isLeader: seat.isLeader,
    onMission: seat.onProposedTeam,
    vote: showLastVote ? (seat.lastVote ?? null) : null,
    missionCard: null,
  }))

  const feed: FeedEntry[] = []
  for (const ev of ui.publicTimeline) {
    const p = ev.payload
    if (ev.type === 'match_initialized') {
      feed.push({
        seq: ev.seq,
        at: ev.timestamp,
        kind: 'system',
        text: '5 人极简阿瓦隆开局：3 蓝（梅林 + 2 忠臣）vs 2 红（刺客 + 1 爪牙）。',
      })
    } else if (ev.type === 'gm_narration') {
      feed.push({
        seq: ev.seq,
        at: ev.timestamp,
        kind: 'gm',
        actorId: 'gm',
        text: String(p.publicSpeech ?? '对局开始。'),
      })
    } else if (ev.type === 'team_proposed') {
      const team = Array.isArray(p.team) ? (p.team as string[]).join('、') : ''
      const speech = typeof p.publicSpeech === 'string' && p.publicSpeech.length > 0 ? `：${p.publicSpeech}` : ''
      feed.push({
        seq: ev.seq,
        at: ev.timestamp,
        kind: 'speech',
        ...(ev.actorId && ev.actorId !== 'engine' ? { actorId: ev.actorId } : {}),
        text: `提议出征队伍 [${team}]${speech}`,
      })
    } else if (ev.type === 'public_speech') {
      feed.push({
        seq: ev.seq,
        at: ev.timestamp,
        kind: 'speech',
        ...(ev.actorId && ev.actorId !== 'engine' ? { actorId: ev.actorId } : {}),
        text: String(p.publicSpeech ?? ''),
      })
    } else if (ev.type === 'team_vote_revealed') {
      const approveCount = Number(p.approveCount ?? 0)
      const rejectCount = Number(p.rejectCount ?? 0)
      const passed = Boolean(p.passed)
      const votesObj = (p.votes ?? {}) as Record<string, string>
      const detail = Object.entries(votesObj)
        .map(([s, v]) => `${s}=${v === 'approve' ? '同意' : '反对'}`)
        .join('，')
      feed.push({
        seq: ev.seq,
        at: ev.timestamp,
        kind: 'vote',
        text: `组队投票：同意 ${approveCount} 票，反对 ${rejectCount} 票（${passed ? '通过' : '否决'}）· ${detail}`,
      })
    } else if (ev.type === 'mission_result_revealed') {
      const round = Number(p.round ?? ui.questRound)
      const sc = Number(p.successCount ?? 0)
      const fc = Number(p.failCount ?? 0)
      const win = p.winner === 'blue' ? '蓝方胜' : '红方胜'
      feed.push({
        seq: ev.seq,
        at: ev.timestamp,
        kind: 'mission',
        text: `第 ${round} 轮任务结束：成功 ${sc} 票，失败 ${fc} 票（${win}）`,
      })
    } else if (ev.type === 'minion_assassination_advice') {
      feed.push({
        seq: ev.seq,
        at: ev.timestamp,
        kind: 'speech',
        ...(ev.actorId && ev.actorId !== 'engine' ? { actorId: ev.actorId } : {}),
        text: `[刺杀建议] ${String(p.publicSpeech ?? '')}`,
      })
    } else if (ev.type === 'assassination_resolved') {
      const target = String(p.targetSeat ?? '')
      const hit = Boolean(p.hitMerlin)
      feed.push({
        seq: ev.seq,
        at: ev.timestamp,
        kind: 'reveal',
        ...(ev.actorId && ev.actorId !== 'engine' ? { actorId: ev.actorId } : {}),
        text: `刺客指认 ${target}：${hit ? '命中梅林，红方反胜' : '未中梅林，蓝方胜'}。`,
      })
    } else if (ev.type === 'terminal_identity_reveal') {
      const winner = p.winner === 'blue' ? '蓝方胜' : '红方胜'
      feed.push({
        seq: ev.seq,
        at: ev.timestamp,
        kind: 'reveal',
        text: `终局底牌公开（${winner}）。`,
      })
    }
  }

  let ballot: BallotView | null = null
  const humanSeatMeta = ui.seats.find((s) => s.isHuman)
  if (ui.phase === 'TEAM_VOTE') {
    ballot = {
      kind: 'team',
      open: true,
      submittedByHuman: humanSeatMeta?.hasSubmittedVote ?? false,
      revealed: null,
      aggregate: null,
    }
  } else if (ui.phase === 'MISSION_EXECUTION') {
    ballot = {
      kind: 'mission',
      open: true,
      submittedByHuman: humanSeatMeta?.hasSubmittedMissionCard ?? false,
      revealed: null,
      aggregate: null,
    }
  }

  const latestRound = ui.roundHistory.length > 0 ? ui.roundHistory[ui.roundHistory.length - 1] : undefined
  if (ballot === null && latestRound && ui.phase !== 'TEAM_PROPOSAL') {
    ballot = {
      kind: 'mission',
      open: false,
      submittedByHuman: false,
      revealed: null,
      aggregate: { success: latestRound.successCount, fail: latestRound.failCount },
    }
  }

  const knownSeats = ui.humanPlayer.visibleRedSeats ?? ui.humanPlayer.teammateSeats ?? []
  const canAdvise =
    ui.phase === 'ASSASSINATION' &&
    ui.assassination?.subStep === 'minion_advice' &&
    ui.humanPlayer.role === 'minion'

  let terminal: TerminalView | undefined
  if (ui.gameOver) {
    terminal = {
      winner: ui.gameOver.winner,
      reason: ui.gameOver.reason,
      outcome: ui.gameOver.outcome,
      roles: (ui.gameOver.revealedRoles ?? {}) as Record<string, AvalonRole>,
      missionResults,
    }
  }

  return {
    matchId: ui.matchId,
    gameId: 'avalon-5p',
    status,
    phase,
    questRound: ui.questRound,
    rejectStreak: ui.rejectStreak,
    requiredTeamSize: ui.currentMissionSize,
    missionResults,
    leaderSeatId: ui.leaderSeat,
    seats,
    feed,
    proposal: ui.proposedTeam.length > 0 ? { team: ui.proposedTeam } : null,
    ballot,
    human: {
      seatId: ui.humanPlayer.seatId,
      role: ui.humanPlayer.role,
      roleLabel: ROLE_LABELS[ui.humanPlayer.role],
      team: ui.humanPlayer.faction,
      knownSeats,
      canFailMission:
        ui.phase === 'MISSION_EXECUTION' &&
        ui.proposedTeam.includes(ui.humanPlayer.seatId) &&
        ui.humanPlayer.allowedMissionCards.includes('fail'),
      assassinationTargets: ui.humanPlayer.legalAssassinationTargets ?? [],
      canAdvise,
    },
    ...(ui.pausedTechError
      ? {
          paused: {
            reason: ui.pausedTechError.reason,
            resumesLeft: ui.pausedTechError.maxTechResumes - ui.pausedTechError.techResumeCount,
          },
        }
      : {}),
    ...(terminal ? { terminal } : {}),
    updatedAt,
  }
}

export class EngineAvalonController implements GameController {
  readonly kind = 'engine-avalon'
  private readonly dataDir: string
  private readonly modelConfig: ModelConfigService
  private readonly engine: GameEngine
  private readonly module = new AvalonGameModule()
  private readonly options: EngineAvalonControllerOptions
  private readonly listeners = new Map<string, Set<(view: MatchView) => void>>()
  private readonly matchIds = new Set<string>()
  private readonly matchMutexes = new Map<string, Promise<unknown>>()
  private readonly activeLoops = new Map<string, Promise<void>>()
  private readonly runtimes = new Map<string, MatchRuntimeHandle>()
  private readonly clientKeys = new Map<string, Set<string>>()
  private closed = false

  constructor(options: EngineAvalonControllerOptions) {
    this.options = options
    this.dataDir = options.dataDir
    this.modelConfig = options.modelConfig
    this.engine = new GameEngine({
      dataDir: options.dataDir,
      publicSpeechMaxChars: 300,
      ...(options.defaultAgentTimeoutMs !== undefined ? { defaultAgentTimeoutMs: options.defaultAgentTimeoutMs } : {}),
      ...(options.retryBackoffMs !== undefined ? { retryBackoffMs: options.retryBackoffMs } : {}),
    })
    this.loadPersistedMatches()
  }

  private metaPath(matchId: string): string {
    const safeId = matchId.replace(/[^A-Za-z0-9._-]/g, '_')
    return join(this.dataDir, 'matches', safeId, 'web-meta.json')
  }

  private loadPersistedMatches(): void {
    const matchesDir = join(this.dataDir, 'matches')
    if (!existsSync(matchesDir)) return
    for (const entry of readdirSync(matchesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const loaded = this.engine.loadMatch<AvalonState>(entry.name)
      if (loaded) {
        this.matchIds.add(loaded.matchId)
        const meta = readJson<MatchClientMeta>(this.metaPath(loaded.matchId))
        if (meta && Array.isArray(meta.committedClientKeys)) {
          this.clientKeys.set(loaded.matchId, new Set(meta.committedClientKeys))
        }
      }
    }
  }

  private persistClientKeys(matchId: string): void {
    const set = this.clientKeys.get(matchId) ?? new Set<string>()
    writeJsonAtomic(this.metaPath(matchId), { committedClientKeys: [...set] })
  }

  private withMatchLock<T>(matchId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.matchMutexes.get(matchId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    this.matchMutexes.set(matchId, next.catch(() => undefined))
    return next
  }

  private buildView(matchId: string): MatchView | undefined {
    if (!this.matchIds.has(matchId)) return undefined
    const snap = this.engine.getSnapshot<AvalonState>(matchId)
    const ui = getAvalonUiView(this.engine, matchId, this.module)
    return mapUiToMatchView(ui, snap.updatedAt)
  }

  private notify(matchId: string): MatchView | undefined {
    const view = this.buildView(matchId)
    if (!view) return undefined
    const subs = this.listeners.get(matchId)
    if (subs) {
      for (const fn of subs) fn(view)
    }
    return view
  }

  private async ensureRuntime(matchId: string): Promise<MatchRuntimeHandle> {
    const existing = this.runtimes.get(matchId)
    if (existing) return existing

    if (this.options.driverFactory) {
      const created = await this.options.driverFactory(matchId)
      this.runtimes.set(matchId, created)
      return created
    }

    const routing = this.modelConfig.routingForMatch()
    const matchRoot = join(this.dataDir, 'matches', matchId.replace(/[^A-Za-z0-9._-]/g, '_'))
    const bootId = randomUUID().slice(0, 8)
    const runtime = new DshAgentRuntime({
      dshHome: join(matchRoot, 'dsh-home'),
      stateDir: join(matchRoot, 'runtime-state'),
      matchId,
      routing,
      roles: defaultRoleBindings(bootId),
      credentials: {
        storePath: this.modelConfig.credentialsPath,
        envAllowlist: [],
      },
      nodeBinDir: this.options.nodeBinDir ?? '/home/oyx/.nvm/versions/node/v24.22.3/bin',
      defaultMaxAttempts: 1,
      ...(this.options.defaultAgentTimeoutMs !== undefined
        ? { defaultTurnTimeoutMs: this.options.defaultAgentTimeoutMs }
        : {}),
    })
    await runtime.start()
    const driver = createAgentTurnDriver(runtime, { maxAttempts: 1, systemPromptMode: 'prepend' })
    const handle: MatchRuntimeHandle = {
      driver,
      close: () => runtime.close(),
    }
    this.runtimes.set(matchId, handle)
    return handle
  }

  private async closeMatchRuntime(matchId: string): Promise<void> {
    const handle = this.runtimes.get(matchId)
    if (!handle) return
    this.runtimes.delete(matchId)
    await handle.close().catch(() => undefined)
  }

  private nextAiActor(matchId: string): string | null {
    const snap = this.engine.getSnapshot<AvalonState>(matchId)
    if (snap.lifecycleStatus !== 'ACTIVE' || snap.phase === 'GAME_OVER') return null
    const legal = this.module.getLegalActions(snap.state)
    const humanSeat = snap.state.humanSeatId
    const aiActor = legal.expectedActors.find((a) => a !== humanSeat)
    return aiActor ?? null
  }

  private ensureAiLoopRunning(matchId: string): void {
    if (this.closed || this.activeLoops.has(matchId)) return
    if (!this.nextAiActor(matchId)) return

    const loop = (async () => {
      try {
        while (!this.closed) {
          const actorToRun = await this.withMatchLock(matchId, async () => {
            const snap = this.engine.getSnapshot<AvalonState>(matchId)
            if (snap.lifecycleStatus !== 'ACTIVE' || snap.phase === 'GAME_OVER') return null
            const legal = this.module.getLegalActions(snap.state)
            const candidate = legal.expectedActors.find((a) => a !== snap.state.humanSeatId)
            if (!candidate) return null

            let handle: MatchRuntimeHandle
            try {
              handle = await this.ensureRuntime(matchId)
            } catch (err) {
              // If runtime boot fails before a turn, surface through a failing driver so E5/E9 handles pause cleanly
              const msg = err instanceof Error ? err.message : String(err)
              const failingDriver: AgentTurnDriver = {
                async runTurn() {
                  throw new Error(msg)
                },
              }
              await this.engine.runAiTurn(matchId, this.module, candidate, failingDriver)
              this.notify(matchId)
              return null
            }

            await this.engine.runAiTurn(matchId, this.module, candidate, handle.driver)
            const updated = this.notify(matchId)
            if (updated && (updated.status === 'COMPLETED' || updated.status === 'ABORTED_TECH_ERROR')) {
              await this.closeMatchRuntime(matchId)
            }
            return candidate
          })

          if (!actorToRun) break
          await new Promise((r) => setTimeout(r, 0))
        }
      } finally {
        this.activeLoops.delete(matchId)
      }
    })()

    this.activeLoops.set(matchId, loop)
  }

  async createMatch(input: CreateMatchInput): Promise<MatchView> {
    const matchId = `m-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`
    const seed = input.seed ?? randomUUID()
    const setupPreview = this.module.setup({
      matchId,
      seed,
      ...(input.humanSeatId !== undefined ? { humanSeatId: input.humanSeatId } : {}),
      participants: SEAT_OR_GM.filter((r): r is AvalonSeatId => r !== 'gm').map((seatId) => ({
        seatId,
        kind: 'ai',
      })),
    })
    const humanSeatId = setupPreview.state.humanSeatId
    const participants = (['seat-1', 'seat-2', 'seat-3', 'seat-4', 'seat-5'] as const).map((seatId) => ({
      seatId,
      kind: seatId === humanSeatId ? ('human' as const) : ('ai' as const),
      displayName: seatId === humanSeatId ? (input.displayName ?? '你') : AVALON_AI_PERSONAS[seatId].displayName,
    }))

    this.engine.createMatch(this.module, {
      matchId,
      seed,
      humanSeatId,
      participants,
    })
    this.matchIds.add(matchId)
    this.clientKeys.set(matchId, new Set())
    this.persistClientKeys(matchId)

    this.ensureAiLoopRunning(matchId)
    return this.buildView(matchId)!
  }

  getMatch(matchId: string): MatchView | undefined {
    const view = this.buildView(matchId)
    if (view && view.status === 'AI_THINKING') {
      this.ensureAiLoopRunning(matchId)
    }
    return view
  }

  async submitAction(matchId: string, submission: HumanSubmission): Promise<ActionOutcome> {
    if (!this.matchIds.has(matchId)) {
      return { ok: false, error: { code: 'ERR_MATCH_NOT_FOUND', message: '对局不存在' } }
    }

    const result = await this.withMatchLock(matchId, async (): Promise<ActionOutcome> => {
      const keys = this.clientKeys.get(matchId) ?? new Set<string>()
      if (keys.has(submission.idempotencyKey)) {
        return { ok: true, duplicate: true, view: this.buildView(matchId)! }
      }

      const snap = this.engine.getSnapshot<AvalonState>(matchId)
      const normalized = normalizeWebAction(submission.action, submission.publicSpeech)
      const res = this.engine.submitHumanAction(matchId, this.module, {
        actorId: snap.state.humanSeatId,
        action: normalized.action,
        ...(normalized.publicSpeech !== undefined ? { publicSpeech: normalized.publicSpeech } : {}),
        clientRequestId: submission.idempotencyKey,
      })

      if (!res.ok) {
        return { ok: false, error: { code: res.error.code, message: res.error.message } }
      }

      keys.add(submission.idempotencyKey)
      this.clientKeys.set(matchId, keys)
      this.persistClientKeys(matchId)

      const view = this.notify(matchId)!
      if (view.status === 'COMPLETED' || view.status === 'ABORTED_TECH_ERROR') {
        await this.closeMatchRuntime(matchId)
      }
      return { ok: true, duplicate: false, view }
    })

    if (result.ok && !result.duplicate) {
      this.ensureAiLoopRunning(matchId)
    }
    return result
  }

  async resume(matchId: string): Promise<MatchView | undefined> {
    if (!this.matchIds.has(matchId)) return undefined
    const view = await this.withMatchLock(matchId, async () => {
      // Rebuild the DSH runtime on resume so updated model-config/credentials take effect immediately.
      await this.closeMatchRuntime(matchId)
      const snap = this.engine.getSnapshot<AvalonState>(matchId)
      if (snap.lifecycleStatus === 'PAUSED_TECH_ERROR') {
        this.engine.resumeFromTechError(matchId, 'retry')
      }
      return this.notify(matchId)
    })
    this.ensureAiLoopRunning(matchId)
    return view
  }

  async invalidatePausedRuntimes(): Promise<void> {
    for (const matchId of [...this.runtimes.keys()]) {
      await this.withMatchLock(matchId, async () => {
        const snap = this.engine.getSnapshot<AvalonState>(matchId)
        if (snap.lifecycleStatus === 'PAUSED_TECH_ERROR') {
          await this.closeMatchRuntime(matchId)
        }
      })
    }
  }

  async abort(matchId: string, _reason?: string): Promise<MatchView | undefined> {
    if (!this.matchIds.has(matchId)) return undefined
    return this.withMatchLock(matchId, async () => {
      const snap = this.engine.getSnapshot<AvalonState>(matchId)
      if (snap.lifecycleStatus === 'PAUSED_TECH_ERROR') {
        this.engine.resumeFromTechError(matchId, 'abort')
      }
      await this.closeMatchRuntime(matchId)
      return this.notify(matchId)
    })
  }

  listMatchIds(): string[] {
    return [...this.matchIds]
  }

  subscribe(matchId: string, listener: (view: MatchView) => void): () => void {
    let set = this.listeners.get(matchId)
    if (!set) {
      set = new Set()
      this.listeners.set(matchId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) {
        this.listeners.delete(matchId)
      }
    }
  }

  /** Helper for E2E/observability tests to inspect engine audit log without exposing via HTTP. */
  getEngineAuditLog(matchId: string) {
    return this.engine.getAuditLog(matchId)
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.allSettled([...this.activeLoops.values()])
    await Promise.allSettled([...this.runtimes.keys()].map((id) => this.closeMatchRuntime(id)))
  }
}
