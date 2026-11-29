/**
 * In-memory demo Avalon controller for the local web desktop (design
 * `r.local-web-play`, `c.scope-mvp`).
 *
 * WARNING: this is the stage-3A stand-in. It implements the same UI contract as
 * the engine-backed controller planned for 3B (5 seats, phases, sealed votes,
 * missions, assassination, pause/abort, E8 idempotency) but keeps the rules
 * simplified: AI turns resolve synchronously and the module does not attempt to
 * be a reference Avalon implementation. Its only job is to let the whole UI be
 * built and self-tested before `packages/games/avalon` lands.
 *
 * No AI private reasoning exists in this controller, so nothing here can leak it.
 *
 * @module @avalon/web/demo-controller
 */

// design: avalon#r.local-web-play
// design: avalon#vr.e8-refresh
// design: avalon#vr.e9-degraded-abort

import { createHash, randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ensurePrivateDir, readJson, writeJsonAtomic } from './storage.ts'
import type {
  ActionOutcome,
  AvalonRole,
  AvalonTeam,
  CreateMatchInput,
  FeedEntry,
  GameController,
  HumanPrivateView,
  MatchPhase,
  MatchStatus,
  MatchStore,
  MatchView,
  PausedView,
  SeatView,
  TerminalView,
} from './types.ts'

/** Ordered seat ids of the MVP. */
export const SEATS = ['seat-1', 'seat-2', 'seat-3', 'seat-4', 'seat-5'] as const

/** Team size required per quest round. */
export const REQUIRED_TEAM_SIZES = [2, 3, 2, 3, 3] as const

/** Blue wins needed to reach the assassination phase. */
const WINS_NEEDED = 3

/** Consecutive rejected votes that hand red the win. */
const REJECT_LIMIT = 5

/** Manual recoveries allowed before the match is aborted (design E9). */
const MAX_TECH_RESUMES = 3

/** Public speech hard cap, counted in Unicode code points (design E6). */
const SPEECH_LIMIT = 300

const ROLE_LABELS: Record<AvalonRole, string> = {
  merlin: '梅林',
  loyal_servant: '忠臣',
  assassin: '刺客',
  minion: '爪牙',
}

const TEAM_OF: Record<AvalonRole, AvalonTeam> = {
  merlin: 'blue',
  loyal_servant: 'blue',
  assassin: 'red',
  minion: 'red',
}

const AI_NAMES: Record<string, string> = {
  'seat-1': '1号',
  'seat-2': '2号',
  'seat-3': '3号',
  'seat-4': '4号',
  'seat-5': '5号',
}

interface DemoSeat {
  seatId: string
  displayName: string
  role: AvalonRole
  isHuman: boolean
}

interface DemoState {
  matchId: string
  seed: string
  phase: MatchPhase
  questRound: number
  rejectStreak: number
  leaderIndex: number
  seats: DemoSeat[]
  humanSeatId: string
  proposalTeam: string[] | null
  /** Seats that already spoke this discussion round. */
  spoken: string[]
  /** Ballot: choices keyed by seat, revealed when every required voter voted. */
  ballot: {
    kind: 'team' | 'mission'
    voters: string[]
    choices: Record<string, 'approve' | 'reject' | 'success' | 'fail'>
    revealed: boolean
  } | null
  minionAdvice: string | null
  missionResults: Array<'success' | 'fail' | null>
  feed: FeedEntry[]
  feedSeq: number
  terminal: TerminalView | null
  paused: PausedView | null
  techResumeCount: number
  /** Idempotency keys already applied in this match. */
  committedKeys: string[]
  updatedAt: string
  /** Loop guard for synchronous AI draining. */
  advancing: boolean
  /** Phase to return to when a technical pause is recovered (design E9). */
  suspendedPhase: MatchPhase | null
}

/** JSON-backed match store: one file per match under `<dataDir>/matches`. */
export class JsonMatchStore implements MatchStore {
  private readonly dir: string

  constructor(dataDir: string) {
    this.dir = ensurePrivateDir(join(dataDir, 'matches'))
  }

  private pathFor(matchId: string): string {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(matchId)) throw new Error('ERR_INVALID_MATCH_ID')
    return join(this.dir, `${matchId}.json`)
  }

  save(view: MatchView): void {
    writeJsonAtomic(this.pathFor(view.matchId), view)
  }

  load(matchId: string): MatchView | undefined {
    return readJson<MatchView>(this.pathFor(matchId))
  }

  list(): MatchView[] {
    const views: MatchView[] = []
    for (const file of readdirFilesSafe(this.dir)) {
      if (!file.endsWith('.json')) continue
      const view = readJson<MatchView>(join(this.dir, file))
      if (view !== undefined && typeof view.matchId === 'string') views.push(view)
    }
    return views
  }
}

function readdirFilesSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** Deterministic 32-bit hash of seed parts. */
function hashSeed(...parts: Array<string | number>): number {
  return createHash('sha256').update(parts.join('|')).digest().readUInt32BE(0)
}

function pick<T>(items: readonly T[], ...parts: Array<string | number>): T {
  return items[hashSeed(...parts) % items.length] as T
}

function truncate(text: string, limit = SPEECH_LIMIT): string {
  const points = Array.from(text)
  return points.length <= limit ? text : points.slice(0, limit).join('')
}

function isSeatId(value: unknown): value is string {
  return typeof value === 'string' && (SEATS as readonly string[]).includes(value)
}

/**
 * Demo controller. Drop-in shape for the engine-backed controller; swap it in
 * `main.ts` during stage 3B.
 */
export class DemoAvalonController implements GameController {
  readonly kind = 'demo'
  private readonly store: MatchStore
  private readonly matches = new Map<string, DemoState>()
  private readonly listeners = new Map<string, Set<(view: MatchView) => void>>()

  constructor(options: { dataDir: string; store?: MatchStore }) {
    this.store = options.store ?? new JsonMatchStore(options.dataDir)
    for (const view of this.store.list()) {
      this.matches.set(view.matchId, {
        matchId: view.matchId,
        seed: '',
        phase: view.phase,
        questRound: view.questRound,
        rejectStreak: view.rejectStreak,
        leaderIndex: Math.max(0, SEATS.indexOf(view.leaderSeatId as (typeof SEATS)[number])),
        seats: view.seats.map((seat) => ({
          seatId: seat.seatId,
          displayName: seat.displayName,
          role: view.human.seatId === seat.seatId
            ? view.human.role
            : (view.terminal?.roles[seat.seatId] as AvalonRole | undefined) ?? 'loyal_servant',
          isHuman: seat.isHuman,
        })),
        humanSeatId: view.human.seatId,
        proposalTeam: view.proposal?.team ?? null,
        spoken: [],
        ballot: null,
        minionAdvice: null,
        missionResults: [...view.missionResults],
        feed: [...view.feed],
        feedSeq: view.feed.length,
        terminal: view.terminal ?? null,
        paused: view.paused ?? null,
        techResumeCount: 0,
        committedKeys: [],
        updatedAt: view.updatedAt,
        advancing: false,
        suspendedPhase: view.phase === 'PAUSED_TECH_ERROR' ? 'TEAM_PROPOSAL' : null,
      })
    }
  }

  async createMatch(input: CreateMatchInput): Promise<MatchView> {
    const seed = input.seed ?? randomUUID()
    const humanSeatId = input.humanSeatId !== undefined && isSeatId(input.humanSeatId)
      ? input.humanSeatId
      : pick(SEATS, seed, 'human-seat')
    const roles = this.assignRoles(seed)
    const seats: DemoSeat[] = SEATS.map((seatId) => ({
      seatId,
      displayName: seatId === humanSeatId
        ? (input.displayName ?? '你')
        : AI_NAMES[seatId] ?? seatId,
      role: roles[seatId] as AvalonRole,
      isHuman: seatId === humanSeatId,
    }))
    const state: DemoState = {
      matchId: `m-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
      seed,
      phase: 'SETUP',
      questRound: 1,
      rejectStreak: 0,
      leaderIndex: 0,
      seats,
      humanSeatId,
      proposalTeam: null,
      spoken: [],
      ballot: null,
      minionAdvice: null,
      missionResults: [null, null, null, null, null],
      feed: [],
      feedSeq: 0,
      terminal: null,
      paused: null,
      techResumeCount: 0,
      committedKeys: [],
      updatedAt: new Date().toISOString(),
      advancing: false,
      suspendedPhase: null,
    }
    this.matches.set(state.matchId, state)
    this.pushFeed(state, 'system', `本局种子 ${seed.slice(0, 8)}：5 人极简阿瓦隆，你的身份见右侧私密视野卡。`)
    state.phase = 'TEAM_PROPOSAL'
    this.pushFeed(state, 'gm', '游戏开始。第 1 轮任务，1 号位队长请提出 2 人出征队伍。')
    this.advance(state)
    return this.commit(state)
  }

  getMatch(matchId: string): MatchView | undefined {
    const state = this.matches.get(matchId)
    return state === undefined ? undefined : this.view(state)
  }

  async submitAction(matchId: string, submission: { action: Record<string, unknown>; publicSpeech?: string; idempotencyKey: string }): Promise<ActionOutcome> {
    const state = this.matches.get(matchId)
    if (state === undefined) return { ok: false, error: { code: 'ERR_MATCH_NOT_FOUND', message: '对局不存在' } }
    if (state.terminal !== null) return { ok: false, error: { code: 'ERR_MATCH_TERMINAL', message: '本局已结束' } }
    if (state.paused !== null) return { ok: false, error: { code: 'ERR_MATCH_PAUSED', message: '本局处于技术暂停，请先恢复或结束' } }
    if (state.committedKeys.includes(submission.idempotencyKey)) {
      return { ok: true, duplicate: true, view: this.view(state) }
    }

    const error = this.applyHumanAction(state, submission.action, submission.publicSpeech)
    if (error !== null) return { ok: false, error }

    state.committedKeys.push(submission.idempotencyKey)
    this.advance(state)
    return { ok: true, duplicate: false, view: this.commit(state) }
  }

  async resume(matchId: string): Promise<MatchView | undefined> {
    const state = this.matches.get(matchId)
    if (state === undefined) return undefined
    // A paused match retries the failed round (E9); a refresh otherwise only
    // re-reads the authoritative state and never replays a submission (E8).
    if (state.paused !== null) {
      state.techResumeCount += 1
      if (state.techResumeCount > MAX_TECH_RESUMES) {
        state.paused = null
        return this.abort(matchId, '技术中断恢复次数已达上限')
      }
      state.paused = null
      state.phase = state.suspendedPhase ?? 'TEAM_PROPOSAL'
      state.suspendedPhase = null
      this.pushFeed(state, 'system', '已恢复失败回合，继续本局。')
      this.advance(state)
      return this.commit(state)
    }
    return this.view(state)
  }

  async abort(matchId: string, reason = '用户结束本局'): Promise<MatchView | undefined> {
    const state = this.matches.get(matchId)
    if (state === undefined) return undefined
    if (state.terminal === null) {
      state.phase = 'ABORTED_TECH_ERROR'
      state.paused = null
      state.terminal = {
        winner: 'none',
        reason,
        outcome: 'aborted_technical',
        roles: {},
        missionResults: [...state.missionResults],
      }
      this.pushFeed(state, 'system', `本局已结束：${reason}`)
    }
    return this.commit(state)
  }

  simulateTechPause(matchId: string): MatchView | undefined {
    const state = this.matches.get(matchId)
    if (state === undefined || state.terminal !== null || state.paused !== null) return state === undefined ? undefined : this.view(state)
    state.suspendedPhase = state.phase
    state.paused = { reason: '演示用技术中断：模拟 AI 连续输出失败', resumesLeft: MAX_TECH_RESUMES - state.techResumeCount }
    state.phase = 'PAUSED_TECH_ERROR'
    this.pushFeed(state, 'system', '技术中断：可重试失败回合，或结束并重开。')
    return this.commit(state)
  }

  listMatchIds(): string[] {
    return [...this.matches.keys()]
  }

  subscribe(matchId: string, listener: (view: MatchView) => void): () => void {
    let set = this.listeners.get(matchId)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(matchId, set)
    }
    set.add(listener)
    return () => set.delete(listener)
  }

  async close(): Promise<void> {
    this.listeners.clear()
    this.matches.clear()
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private assignRoles(seed: string): Record<string, AvalonRole> {
    const roles: AvalonRole[] = ['merlin', 'loyal_servant', 'loyal_servant', 'assassin', 'minion']
    const ordered = [...roles]
    for (let index = ordered.length - 1; index > 0; index--) {
      const swap = hashSeed(seed, 'role', index) % (index + 1)
      const temp = ordered[index] as AvalonRole
      ordered[index] = ordered[swap] as AvalonRole
      ordered[swap] = temp
    }
    const bySeat: Record<string, AvalonRole> = {}
    SEATS.forEach((seatId, index) => {
      bySeat[seatId] = ordered[index] as AvalonRole
    })
    return bySeat
  }

  private seat(state: DemoState, seatId: string): DemoSeat | undefined {
    return state.seats.find((seat) => seat.seatId === seatId)
  }

  private human(state: DemoState): DemoSeat {
    return this.seat(state, state.humanSeatId) as DemoSeat
  }

  private leader(state: DemoState): string {
    return SEATS[state.leaderIndex % SEATS.length] as string
  }

  private requiredTeamSize(state: DemoState): number {
    return REQUIRED_TEAM_SIZES[Math.min(state.questRound, REQUIRED_TEAM_SIZES.length) - 1] as number
  }

  private blueWins(state: DemoState): number {
    return state.missionResults.filter((result) => result === 'success').length
  }

  private redWins(state: DemoState): number {
    return state.missionResults.filter((result) => result === 'fail').length
  }

  private pushFeed(state: DemoState, kind: FeedEntry['kind'], text: string, actorId?: string): void {
    state.feedSeq += 1
    state.feed.push({
      seq: state.feedSeq,
      at: new Date().toISOString(),
      kind,
      ...(actorId === undefined ? {} : { actorId }),
      text: truncate(text),
    })
  }

  /** Ask for human input if the current phase needs it, otherwise keep playing. */
  private advance(state: DemoState): void {
    if (state.advancing) return
    state.advancing = true
    try {
      for (let guard = 0; guard < 200; guard++) {
        if (state.terminal !== null || state.paused !== null) return
        if (state.phase === 'SETUP') {
          state.phase = 'TEAM_PROPOSAL'
          continue
        }
        if (state.phase === 'TEAM_PROPOSAL') {
          if (this.leader(state) === state.humanSeatId) return
          this.aiPropose(state)
          continue
        }
        if (state.phase === 'DISCUSSION') {
          if (!state.spoken.includes(state.humanSeatId)) return
          this.aiSpeak(state)
          continue
        }
        if (state.phase === 'TEAM_VOTE') {
          this.ensureBallot(state, 'team')
          if (!(state.humanSeatId in (state.ballot?.choices ?? {}))) return
          this.aiVote(state)
          if (!this.ballotComplete(state)) return
          this.resolveTeamVote(state)
          continue
        }
        if (state.phase === 'MISSION_EXECUTION') {
          this.ensureBallot(state, 'mission')
          const voters = state.ballot?.voters ?? []
          if (voters.includes(state.humanSeatId) && !(state.humanSeatId in (state.ballot?.choices ?? {}))) return
          this.aiMission(state)
          if (!this.ballotComplete(state)) return
          this.resolveMission(state)
          continue
        }
        if (state.phase === 'ASSASSINATION') {
          if (state.minionAdvice === null) {
            const minion = state.seats.find((seat) => seat.role === 'minion')
            if (minion?.isHuman === true) return
            this.aiAdvise(state)
            continue
          }
          if (this.terminalIfDone(state)) return
          if (this.human(state).role === 'assassin') return
          this.aiAssassinate(state)
          continue
        }
        return
      }
    } finally {
      state.advancing = false
    }
  }

  private terminalIfDone(state: DemoState): boolean {
    return state.terminal !== null
  }

  private ballotComplete(state: DemoState): boolean {
    const ballot = state.ballot
    if (ballot === null) return false
    return ballot.voters.every((voter) => voter in ballot.choices)
  }

  private aiSpeechLine(state: DemoState, seat: DemoSeat): string {
    const round = state.questRound
    const lines = [
      '这轮我先看队伍构成，暂不急着表态。',
      '上一轮的票型有点反常，我倾向保守一些。',
      '我认为队伍里应该带上能自证的人。',
      '这轮队伍如果不带红方，我投同意。',
      '我的直觉告诉我有人在带节奏，先观察。',
      '从任务结果看，蓝方需要更谨慎地选人。',
      '我先同意，但下一轮必须换人验证。',
      '这次我不太放心队长的选择。',
    ]
    const seatIndex = Number(seat.seatId.replace('seat-', '')) || 0
    const index = (hashSeed(state.seed, 'speech', seat.seatId, round) + seatIndex) % lines.length
    return lines[index] as string
  }

  private aiPropose(state: DemoState): void {
    const leaderId = this.leader(state)
    const leaderSeat = this.seat(state, leaderId) as DemoSeat
    const size = this.requiredTeamSize(state)
    const others = SEATS.filter((seatId) => seatId !== leaderId)
    const picked = [leaderId]
    let index = 0
    while (picked.length < size && index < others.length) {
      const candidate = others[(index + hashSeed(state.seed, 'proposal', state.questRound, leaderId)) % others.length] as string
      if (!picked.includes(candidate)) picked.push(candidate)
      index += 1
    }
    state.proposalTeam = picked
    state.phase = 'DISCUSSION'
    state.spoken = [leaderId]
    this.pushFeed(state, 'gm', `第 ${state.questRound} 轮：${leaderSeat.displayName} 提议 ${picked.map((id) => this.seat(state, id)?.displayName ?? id).join('、')} 出征。`, 'gm')
    this.pushFeed(state, 'speech', this.aiSpeechLine(state, leaderSeat), leaderId)
  }

  private aiSpeak(state: DemoState): void {
    for (const seatId of SEATS) {
      if (state.spoken.includes(seatId)) continue
      const seat = this.seat(state, seatId)
      if (seat === undefined || seat.isHuman) continue
      state.spoken.push(seatId)
      this.pushFeed(state, 'speech', this.aiSpeechLine(state, seat), seatId)
    }
    if (SEATS.every((seatId) => state.spoken.includes(seatId))) state.phase = 'TEAM_VOTE'
  }

  private ensureBallot(state: DemoState, kind: 'team' | 'mission'): void {
    if (state.ballot !== null && state.ballot.kind === kind && !state.ballot.revealed) return
    if (kind === 'team') this.openTeamBallot(state)
    else this.openMissionBallot(state)
  }

  private openTeamBallot(state: DemoState): void {
    state.ballot = { kind: 'team', voters: [...SEATS], choices: {}, revealed: false }
    this.pushFeed(state, 'system', '组队投票开始：5 人同步暗选，收齐后一次性公开票型。')
  }

  private aiVote(state: DemoState): void {
    const ballot = state.ballot
    if (ballot === null) return
    const team = state.proposalTeam ?? []
    for (const seatId of ballot.voters) {
      if (seatId in ballot.choices) continue
      const seat = this.seat(state, seatId)
      if (seat === undefined || seat.isHuman) continue
      const teamOfSeat = TEAM_OF[seat.role]
      let approve: boolean
      if (teamOfSeat === 'red') approve = team.includes(seatId)
      else if (seat.role === 'merlin') {
        // Merlin rejects a team that carries a known red seat.
        const redSeats = state.seats.filter((candidate) => TEAM_OF[candidate.role] === 'red').map((candidate) => candidate.seatId)
        approve = team.every((member) => !redSeats.includes(member))
      } else {
        approve = hashSeed(state.seed, 'vote', state.questRound, seatId) % 3 !== 0
      }
      ballot.choices[seatId] = approve ? 'approve' : 'reject'
    }
  }

  private resolveTeamVote(state: DemoState): void {
    const ballot = state.ballot
    if (ballot === null) return
    ballot.revealed = true
    const approves = Object.values(ballot.choices).filter((choice) => choice === 'approve').length
    const line = SEATS.map((seatId) => `${this.seat(state, seatId)?.displayName ?? seatId}:${ballot.choices[seatId] === 'approve' ? '同意' : '反对'}`).join('，')
    this.pushFeed(state, 'vote', `组队投票结果（同意 ${approves}/5）：${line}`)
    if (approves >= 3) {
      state.phase = 'MISSION_EXECUTION'
      this.pushFeed(state, 'system', '队伍通过，进入任务执行。')
      return
    }
    state.rejectStreak += 1
    if (state.rejectStreak >= REJECT_LIMIT) {
      this.finish(state, 'red', '连续 5 次组队被否决，红方直接获胜')
      return
    }
    state.leaderIndex = (state.leaderIndex + 1) % SEATS.length
    state.phase = 'TEAM_PROPOSAL'
    state.proposalTeam = null
    state.spoken = []
    this.pushFeed(state, 'gm', `队伍被否决（第 ${state.rejectStreak} 次），队长传给了 ${this.seat(state, this.leader(state))?.displayName ?? ''}。`, 'gm')
  }

  private openMissionBallot(state: DemoState): void {
    const team = state.proposalTeam ?? []
    state.ballot = { kind: 'mission', voters: team, choices: {}, revealed: false }
    this.pushFeed(state, 'system', `任务执行：${team.map((id) => this.seat(state, id)?.displayName ?? id).join('、')} 暗投任务牌。`)
  }

  private aiMission(state: DemoState): void {
    const ballot = state.ballot
    if (ballot === null) return
    for (const seatId of ballot.voters) {
      if (seatId in ballot.choices) continue
      const seat = this.seat(state, seatId)
      if (seat === undefined || seat.isHuman) continue
      if (TEAM_OF[seat.role] === 'blue') {
        ballot.choices[seatId] = 'success'
      } else {
        ballot.choices[seatId] = hashSeed(state.seed, 'mission', state.questRound, seatId) % 2 === 0 ? 'fail' : 'success'
      }
    }
  }

  private resolveMission(state: DemoState): void {
    const ballot = state.ballot
    if (ballot === null) return
    const failCount = Object.values(ballot.choices).filter((choice) => choice === 'fail').length
    const successCount = Object.values(ballot.choices).filter((choice) => choice === 'success').length
    state.missionResults[state.questRound - 1] = failCount >= 1 ? 'fail' : 'success'
    this.pushFeed(state, 'mission', `第 ${state.questRound} 轮任务结束：成功 ${successCount} 张，失败 ${failCount} 张。`)
    state.proposalTeam = null

    if (this.redWins(state) >= WINS_NEEDED) {
      this.finish(state, 'red', '红方先赢下 3 轮任务')
      return
    }
    if (this.blueWins(state) >= WINS_NEEDED) {
      state.phase = 'ASSASSINATION'
      this.pushFeed(state, 'gm', '蓝方完成 3 轮任务，进入刺杀阶段：爪牙先给建议，刺客指认梅林。', 'gm')
      return
    }
    state.questRound += 1
    state.rejectStreak = 0
    state.leaderIndex = (state.leaderIndex + 1) % SEATS.length
    state.phase = 'TEAM_PROPOSAL'
    state.spoken = []
    this.pushFeed(state, 'gm', `进入第 ${state.questRound} 轮，队长 ${this.seat(state, this.leader(state))?.displayName ?? ''}。`, 'gm')
  }

  private aiAdvise(state: DemoState): void {
    const minion = state.seats.find((seat) => seat.role === 'minion')
    const target = this.seatsByRole(state, 'blue')
    const hint = pick(target, state.seed, 'advice').replace('seat-', '')
    const advice = `我看 ${hint} 号位比较像梅林，建议刺客指认他。`
    state.minionAdvice = advice
    if (minion !== undefined) this.pushFeed(state, 'speech', advice, minion.seatId)
  }

  private seatsByRole(state: DemoState, team: AvalonTeam): string[] {
    return state.seats.filter((seat) => TEAM_OF[seat.role] === team).map((seat) => seat.seatId)
  }

  private aiAssassinate(state: DemoState): void {
    const assassin = state.seats.find((seat) => seat.role === 'assassin')
    if (assassin === undefined || assassin.isHuman) return
    const blueSeats = state.seats.filter((seat) => TEAM_OF[seat.role] === 'blue').map((seat) => seat.seatId)
    const target = pick(blueSeats, state.seed, 'assassinate', state.questRound)
    this.applyAssassination(state, target)
  }

  private applyAssassination(state: DemoState, targetSeatId: string): void {
    const target = this.seat(state, targetSeatId)
    if (target === undefined) return
    this.pushFeed(state, 'reveal', `刺客指认 ${target.displayName}。`)
    if (target.role === 'merlin') {
      this.finish(state, 'red', '刺客指认命中梅林，红方反败为胜')
    } else {
      this.finish(state, 'blue', `刺客指认 ${target.displayName}（${ROLE_LABELS[target.role]}）未命中梅林，蓝方获胜`)
    }
  }

  private finish(state: DemoState, winner: AvalonTeam, reason: string): void {
    state.phase = 'GAME_OVER'
    state.terminal = {
      winner,
      reason,
      outcome: 'completed',
      roles: Object.fromEntries(state.seats.map((seat) => [seat.seatId, seat.role])) as Record<string, AvalonRole>,
      missionResults: [...state.missionResults],
    }
    state.ballot = null
    this.pushFeed(state, 'reveal', `终局：${reason}。`)
  }

  private applyHumanAction(
    state: DemoState,
    action: Record<string, unknown>,
    publicSpeech: string | undefined,
  ): { code: string; message: string } | null {
    const human = this.human(state)
    const phase = state.phase

    if (phase === 'TEAM_PROPOSAL') {
      if (this.leader(state) !== state.humanSeatId) {
        return { code: 'ERR_NOT_EXPECTED_ACTOR', message: '当前不是你的回合：只有队长可以提议队伍' }
      }
      if (action.type !== 'propose_team') return { code: 'ERR_INVALID_SCHEMA', message: '当前阶段需要 propose_team 行动' }
      const team = action.team
      if (!Array.isArray(team) || !team.every(isSeatId)) {
        return { code: 'ERR_INVALID_ACTION', message: '队伍必须由合法座位组成' }
      }
      const unique = [...new Set(team)]
      if (unique.length !== team.length) return { code: 'ERR_INVALID_ACTION', message: '队伍中不能有重复座位' }
      if (team.length !== this.requiredTeamSize(state)) {
        return { code: 'ERR_INVALID_ACTION', message: `本轮需要 ${this.requiredTeamSize(state)} 人出征，收到 ${team.length} 人` }
      }
      state.proposalTeam = team as string[]
      state.phase = 'DISCUSSION'
      state.spoken = []
      this.pushFeed(state, 'gm', `你提议 ${team.map((id) => this.seat(state, id)?.displayName ?? id).join('、')} 出征。`, 'gm')
      return null
    }

    if (phase === 'DISCUSSION') {
      if (action.type !== 'speak') return { code: 'ERR_INVALID_SCHEMA', message: '当前阶段需要 speak 行动' }
      const text = (publicSpeech ?? action.text ?? '').toString().trim()
      if (text.length === 0) return { code: 'ERR_INVALID_SCHEMA', message: '公开发言不能为空' }
      state.spoken.push(state.humanSeatId)
      this.pushFeed(state, 'speech', truncate(text), state.humanSeatId)
      this.aiSpeak(state)
      return null
    }

    if (phase === 'TEAM_VOTE') {
      if (action.type !== 'vote' || (action.vote !== 'approve' && action.vote !== 'reject')) {
        return { code: 'ERR_INVALID_SCHEMA', message: '请选择同意或反对' }
      }
      this.ensureBallot(state, 'team')
      state.ballot!.choices[state.humanSeatId] = action.vote
      this.aiVote(state)
      if (this.ballotComplete(state)) this.resolveTeamVote(state)
      return null
    }

    if (phase === 'MISSION_EXECUTION') {
      if (action.type !== 'mission' || (action.card !== 'success' && action.card !== 'fail')) {
        return { code: 'ERR_INVALID_SCHEMA', message: '请选择任务成功或失败' }
      }
      const team = state.proposalTeam ?? []
      if (!team.includes(state.humanSeatId)) {
        return { code: 'ERR_NOT_EXPECTED_ACTOR', message: '你不在本轮出征队伍中' }
      }
      if (action.card === 'fail' && TEAM_OF[human.role] === 'blue') {
        return { code: 'ERR_GOOD_CANNOT_FAIL', message: '蓝方只能投任务成功，请重新选择' }
      }
      this.ensureBallot(state, 'mission')
      state.ballot!.choices[state.humanSeatId] = action.card
      this.aiMission(state)
      if (this.ballotComplete(state)) this.resolveMission(state)
      return null
    }

    if (phase === 'ASSASSINATION') {
      if (human.role === 'minion') {
        if (action.type !== 'advise') return { code: 'ERR_INVALID_SCHEMA', message: '作为爪牙，你只能提交一次公开建议' }
        if (state.minionAdvice !== null) return { code: 'ERR_INVALID_ACTION', message: '本局你已经给过建议' }
        const text = (publicSpeech ?? action.text ?? '').toString().trim()
        if (text.length === 0) return { code: 'ERR_INVALID_SCHEMA', message: '建议内容不能为空' }
        state.minionAdvice = truncate(text)
        this.pushFeed(state, 'speech', truncate(text), state.humanSeatId)
        this.aiAssassinate(state)
        return null
      }
      if (human.role !== 'assassin') return { code: 'ERR_NOT_EXPECTED_ACTOR', message: '你不需要参与刺杀' }
      if (action.type !== 'assassinate') return { code: 'ERR_INVALID_SCHEMA', message: '请指认一名蓝方座位' }
      const target = action.targetSeat
      if (!isSeatId(target)) return { code: 'ERR_INVALID_ACTION', message: '目标必须是合法座位' }
      const targetSeat = this.seat(state, target)
      if (targetSeat === undefined || TEAM_OF[targetSeat.role] !== 'blue') {
        return { code: 'ERR_INVALID_ACTION', message: '只能指认蓝方座位' }
      }
      this.applyAssassination(state, target)
      return null
    }

    return { code: 'ERR_INVALID_ACTION', message: `当前阶段 ${phase} 不接受行动` }
  }

  private commit(state: DemoState): MatchView {
    state.updatedAt = new Date().toISOString()
    const view = this.view(state)
    this.store.save(view)
    for (const listener of this.listeners.get(state.matchId) ?? []) listener(view)
    return view
  }

  /** Project the internal state into the browser contract. */
  private view(state: DemoState): MatchView {
    const human = this.human(state)
    const phase = state.phase
    const status: MatchStatus = state.terminal !== null
      ? (state.terminal.outcome === 'aborted_technical' ? 'ABORTED_TECH_ERROR' : 'COMPLETED')
      : state.paused !== null
        ? 'PAUSED_TECH_ERROR'
        : 'AWAITING_HUMAN'

    const redSeats = state.seats.filter((seat) => TEAM_OF[seat.role] === 'red').map((seat) => seat.seatId)
    const knownSeats = TEAM_OF[human.role] === 'red'
      ? state.seats.filter((seat) => seat.seatId !== human.seatId && TEAM_OF[seat.role] === 'red').map((seat) => seat.seatId)
      : human.role === 'merlin'
        ? redSeats
        : []

    const ballot = state.ballot
    const seats: SeatView[] = state.seats.map((seat) => ({
      seatId: seat.seatId,
      displayName: seat.displayName,
      isHuman: seat.isHuman,
      isLeader: this.leader(state) === seat.seatId && state.terminal === null && state.paused === null,
      onMission: (state.proposalTeam ?? []).includes(seat.seatId),
      vote: ballot?.kind === 'team' && ballot.revealed
        ? (ballot.choices[seat.seatId] === 'approve' || ballot.choices[seat.seatId] === 'reject'
          ? ballot.choices[seat.seatId] as 'approve' | 'reject'
          : null)
        : null,
      missionCard: null,
    }))

    const humanPrivate: HumanPrivateView = {
      seatId: human.seatId,
      role: human.role,
      roleLabel: ROLE_LABELS[human.role],
      team: TEAM_OF[human.role],
      knownSeats,
      canFailMission: TEAM_OF[human.role] === 'red'
        && phase === 'MISSION_EXECUTION'
        && (state.proposalTeam ?? []).includes(human.seatId),
      assassinationTargets: human.role === 'assassin' && phase === 'ASSASSINATION'
        ? state.seats.filter((seat) => TEAM_OF[seat.role] === 'blue').map((seat) => seat.seatId)
        : [],
      canAdvise: human.role === 'minion' && phase === 'ASSASSINATION' && state.minionAdvice === null,
    }

    return {
      matchId: state.matchId,
      gameId: 'avalon-5p-demo',
      status,
      phase,
      questRound: state.questRound,
      rejectStreak: state.rejectStreak,
      requiredTeamSize: this.requiredTeamSize(state),
      missionResults: [...state.missionResults],
      leaderSeatId: this.leader(state),
      seats,
      feed: [...state.feed],
      proposal: state.proposalTeam === null ? null : { team: [...state.proposalTeam] },
      ballot: ballot === null ? null : {
        kind: ballot.kind,
        open: !ballot.revealed,
        submittedByHuman: state.humanSeatId in ballot.choices,
        revealed: ballot.kind === 'team' && ballot.revealed
          ? Object.fromEntries(
            Object.entries(ballot.choices)
              .filter(([, choice]) => choice === 'approve' || choice === 'reject')
              .map(([seatId, choice]) => [seatId, choice as 'approve' | 'reject']),
          )
          : null,
        aggregate: ballot.kind === 'mission' && ballot.revealed
          ? {
              success: Object.values(ballot.choices).filter((choice) => choice === 'success').length,
              fail: Object.values(ballot.choices).filter((choice) => choice === 'fail').length,
            }
          : null,
      },
      human: humanPrivate,
      ...(state.paused === null ? {} : { paused: { ...state.paused } }),
      ...(state.terminal === null ? {} : { terminal: state.terminal }),
      updatedAt: state.updatedAt,
    }
  }
}
