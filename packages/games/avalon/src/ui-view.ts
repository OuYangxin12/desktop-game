/**
 * M1 Human UI projection (`AvalonUiView`).
 * Constructed strictly from `GameEngine.getUiHumanView(...)`, never reading raw
 * engine state or exposing any AI `privateThought`.
 */

import type { GameEngine } from '../../../engine/src/engine.ts'
import { sanitizePayload } from '../../../engine/src/visibility-filter.ts'
import type { AvalonGameModule } from './avalon-module.ts'
import {
  AVALON_SEATS,
  factionOfRole,
  MAX_REJECT_STREAK,
  MISSION_TEAM_SIZES,
  type AvalonAction,
  type AvalonPhase,
  type AvalonRole,
  type AvalonRoundRecord,
  type AvalonSeatId,
  type AvalonUiSeatSummary,
  type AvalonUiView,
  type AvalonVoteHistoryRecord,
  type AssassinationSubStep,
} from './types.ts'

type EngineUiOutput = ReturnType<GameEngine['getUiHumanView']>

function buildVisionSummary(role: AvalonRole, redSeats?: AvalonSeatId[], teammates?: AvalonSeatId[]): string {
  switch (role) {
    case 'merlin':
      return `你是梅林（蓝方）。已知红方座位：${(redSeats ?? []).join('、')}（不区分刺客与爪牙）。`
    case 'loyal_servant':
      return '你是忠臣（蓝方）。无额外开局视野，请通过发言与投票推理。'
    case 'assassin':
      return `你是刺客（红方）。你的红方队友是：${(teammates ?? []).join('、')}。`
    case 'minion':
      return `你是爪牙（红方）。你的红方队友是：${(teammates ?? []).join('、')}。`
  }
}

// design: avalon#c.scope-mvp
// design: avalon#inv.zero-leak
export function buildAvalonUiView(engineUiView: EngineUiOutput): AvalonUiView {
  const { snapshot, scopedFeed, visibilitySlice, legalActions } = engineUiView
  const pub = sanitizePayload(visibilitySlice.publicSummary)
  const priv = sanitizePayload(visibilitySlice.privateInfo ?? {})

  const phase = (typeof pub.phase === 'string' ? pub.phase : snapshot.phase) as AvalonPhase
  const questRound = typeof pub.questRound === 'number' ? pub.questRound : 1
  const rejectStreak = typeof pub.rejectStreak === 'number' ? pub.rejectStreak : 0
  const currentMissionSize =
    typeof pub.currentMissionSize === 'number'
      ? pub.currentMissionSize
      : (MISSION_TEAM_SIZES[questRound - 1] ?? 2)
  const leaderSeat = (typeof pub.leaderSeat === 'string' ? pub.leaderSeat : 'seat-1') as AvalonSeatId
  const proposedTeam = (Array.isArray(pub.proposedTeam) ? pub.proposedTeam : []) as AvalonSeatId[]
  const blueWins = typeof pub.blueWins === 'number' ? pub.blueWins : 0
  const redWins = typeof pub.redWins === 'number' ? pub.redWins : 0
  const seatNames = (pub.seatNames ?? {}) as Partial<Record<AvalonSeatId, string>>
  const submittedVoteSeats = new Set<string>(
    Array.isArray(pub.submittedVoteSeats) ? (pub.submittedVoteSeats as string[]) : [],
  )
  const submittedMissionSeats = new Set<string>(
    Array.isArray(pub.submittedMissionSeats) ? (pub.submittedMissionSeats as string[]) : [],
  )
  const roundHistory = (Array.isArray(pub.roundHistory) ? pub.roundHistory : []) as AvalonRoundRecord[]
  const voteHistory = (Array.isArray(pub.voteHistory) ? pub.voteHistory : []) as AvalonVoteHistoryRecord[]
  const latestVote = voteHistory.length > 0 ? voteHistory[voteHistory.length - 1] : undefined

  const humanSeatId = (priv.seatId ?? snapshot.roleMatrix.humanSeatId ?? 'seat-1') as AvalonSeatId
  const humanRole = (priv.role ?? snapshot.roleMatrix.seatRoles[humanSeatId] ?? 'loyal_servant') as AvalonRole
  const humanFaction = factionOfRole(humanRole)
  const visibleRedSeats = Array.isArray(priv.redSeats) ? (priv.redSeats as AvalonSeatId[]) : undefined
  const teammateSeats = Array.isArray(priv.teammateSeats) ? (priv.teammateSeats as AvalonSeatId[]) : undefined
  const legalAssassinationTargets = Array.isArray(priv.legalAssassinationTargets)
    ? (priv.legalAssassinationTargets as AvalonSeatId[])
    : undefined

  const seats: AvalonUiSeatSummary[] = AVALON_SEATS.map((seatId) => ({
    seatId,
    displayName: seatNames[seatId] ?? seatId,
    isHuman: seatId === humanSeatId,
    isLeader: seatId === leaderSeat,
    onProposedTeam: proposedTeam.includes(seatId),
    hasSubmittedVote: submittedVoteSeats.has(seatId),
    hasSubmittedMissionCard: submittedMissionSeats.has(seatId),
    ...(latestVote?.votes?.[seatId] ? { lastVote: latestVote.votes[seatId] } : {}),
  }))

  const terminalEvent = scopedFeed.events.find((e) => e.type === 'terminal_identity_reveal')
  const revealedRoles =
    terminalEvent?.payload && typeof terminalEvent.payload.roles === 'object'
      ? (terminalEvent.payload.roles as Record<AvalonSeatId, AvalonRole>)
      : undefined

  const assassinationSubStep =
    typeof pub.assassinationSubStep === 'string' ? (pub.assassinationSubStep as AssassinationSubStep) : undefined
  const minionAdvice =
    pub.minionAdvice && typeof pub.minionAdvice === 'object'
      ? (pub.minionAdvice as { seatId: AvalonSeatId; speech: string })
      : undefined
  const assassinationResult =
    pub.assassinationResult && typeof pub.assassinationResult === 'object'
      ? (pub.assassinationResult as { targetSeat: AvalonSeatId; hitMerlin: boolean })
      : undefined

  return {
    matchId: snapshot.matchId,
    lifecycleStatus: snapshot.lifecycleStatus,
    phase,
    stepSeq: snapshot.stepSeq,
    questRound,
    rejectStreak,
    maxRejectStreak: MAX_REJECT_STREAK,
    missionTeamSizes: [...MISSION_TEAM_SIZES],
    currentMissionSize,
    leaderSeat,
    proposedTeam,
    blueWins,
    redWins,
    seats,
    humanPlayer: {
      seatId: humanSeatId,
      role: humanRole,
      faction: humanFaction,
      visionSummary: buildVisionSummary(humanRole, visibleRedSeats, teammateSeats),
      ...(visibleRedSeats ? { visibleRedSeats } : {}),
      ...(teammateSeats ? { teammateSeats } : {}),
      allowedMissionCards: humanFaction === 'blue' ? ['success'] : ['success', 'fail'],
      ...(legalAssassinationTargets ? { legalAssassinationTargets } : {}),
    },
    legalActions,
    roundHistory,
    voteHistory,
    publicTimeline: scopedFeed.events.map((ev) => ({
      ...ev,
      payload: sanitizePayload(ev.payload),
    })),
    ...(phase === 'ASSASSINATION' || assassinationResult || minionAdvice
      ? {
          assassination: {
            ...(assassinationSubStep ? { subStep: assassinationSubStep } : {}),
            ...(minionAdvice ? { minionAdvice } : {}),
            ...(assassinationResult
              ? { targetSeat: assassinationResult.targetSeat, hitMerlin: assassinationResult.hitMerlin }
              : {}),
          },
        }
      : {}),
    ...(snapshot.lifecycleStatus === 'PAUSED_TECH_ERROR' && snapshot.pausedContext
      ? {
          pausedTechError: {
            suspendedPhase: snapshot.pausedContext.suspendedPhase,
            suspendedStepSeq: snapshot.pausedContext.suspendedStepSeq,
            failedActorId: snapshot.pausedContext.failedActorId,
            techResumeCount: snapshot.techResumeCount,
            maxTechResumes: 3,
            canRetry: snapshot.techResumeCount < 3,
            reason: snapshot.pausedContext.triggerReason,
          },
        }
      : {}),
    ...(phase === 'GAME_OVER' || snapshot.lifecycleStatus === 'ABORTED_TECH_ERROR'
      ? {
          gameOver: {
            outcome: snapshot.victory?.outcome ?? (snapshot.lifecycleStatus === 'ABORTED_TECH_ERROR' ? 'aborted_technical' : 'completed'),
            winner: ((pub.winner as string) ?? snapshot.victory?.winner ?? 'none') as 'blue' | 'red' | 'none',
            reason: (pub.winReason as string) ?? snapshot.victory?.reason ?? 'unknown',
            ...(revealedRoles ? { revealedRoles } : {}),
          },
        }
      : {}),
  }
}

export function getAvalonUiView(engine: GameEngine, matchId: string, module: AvalonGameModule): AvalonUiView {
  return buildAvalonUiView(engine.getUiHumanView(matchId, module))
}

export type AvalonHumanSubmission = {
  actorId: AvalonSeatId
  action: AvalonAction
  publicSpeech?: string
  clientRequestId?: string
}
