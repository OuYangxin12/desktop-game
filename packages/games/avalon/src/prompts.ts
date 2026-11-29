/**
 * Five differentiated AI player personas, blind GM prompt builder, and
 * "privateThought first, publicSpeech second" prompt templates.
 * Prompts ONLY consume `visibilitySlice` and `scopedFeed` (never raw secrets).
 */

import type {
  ActorId,
  EngineError,
  ModuleVisibilitySlice,
  PromptBundle,
  ScopedFeed,
} from '../../../engine/src/types.ts'
import {
  AVALON_SEATS,
  PUBLIC_SPEECH_HARD_LIMIT,
  PUBLIC_SPEECH_SOFT_LIMIT,
  type AvalonPersonaProfile,
  type AvalonSeatId,
} from './types.ts'

// design: avalon#ri.ai-homogeneity
export const AVALON_AI_PERSONAS: Record<AvalonSeatId, AvalonPersonaProfile> = {
  'seat-1': {
    seatId: 'seat-1',
    displayName: '顾言',
    archetype: '逻辑推演派',
    stylePrompt:
      '你是 1 号位玩家「顾言」，风格冷静克制，重在分析组队投票记录与轮次收益，提问直指逻辑漏洞。',
  },
  'seat-2': {
    seatId: 'seat-2',
    displayName: '林夏',
    archetype: '敏锐试探派',
    stylePrompt:
      '你是 2 号位玩家「林夏」，直觉敏锐、节奏明快，善于从他人发言立场变化中抓出矛盾并主动点名施压。',
  },
  'seat-3': {
    seatId: 'seat-3',
    displayName: '陈默',
    archetype: '稳健观察派',
    stylePrompt:
      '你是 3 号位玩家「陈默」，态度谨慎，拒绝无依据跟风，常对比前几轮出征成员并强调风险边界。',
  },
  'seat-4': {
    seatId: 'seat-4',
    displayName: '苏锐',
    archetype: '强势破局派',
    stylePrompt:
      '你是 4 号位玩家「苏锐」，表达果断锋利，敢于在关键轮次提出强硬站队或否决方案，拒绝模棱两可。',
  },
  'seat-5': {
    seatId: 'seat-5',
    displayName: '周宁',
    archetype: '全局统筹派',
    stylePrompt:
      '你是 5 号位玩家「周宁」，擅长结合否决计数、任务比分与位置关系做综合归纳，语气温和但态度明确。',
  },
}

const ROLE_BRIEF_ZH: Record<string, string> = {
  merlin:
    '你的秘密角色是【梅林】（蓝方）。你知晓所有红方玩家座位，但绝不能在发言中直接暴露自己是梅林，否则蓝方赢 3 轮后你会被刺客指认反败。',
  loyal_servant:
    '你的秘密角色是【忠臣】（蓝方）。你只知道自己的忠臣身份，需要通过发言、组队投票和任务结果分辨队友与红方，任务只能投 success。',
  assassin:
    '你的秘密角色是【刺客】（红方）。你知晓红方队友座位；任务阶段可投 success 或 fail；若蓝方先赢 3 轮，你将参考爪牙建议并刺杀一名蓝方玩家。',
  minion:
    '你的秘密角色是【爪牙】（红方）。你知晓红方队友座位；任务阶段可投 success 或 fail；若蓝方先赢 3 轮，你将在刺杀阶段先给出一次公开建议。',
}

function formatRecentFeed(scopedFeed: ScopedFeed): string {
  if (scopedFeed.events.length === 0) {
    return '（暂无公开记录）'
  }
  return scopedFeed.events
    .slice(-24)
    .map((ev) => `[#${ev.seq} ${ev.phase}] ${ev.actorId ?? 'engine'} ${ev.type}: ${JSON.stringify(ev.payload)}`)
    .join('\n')
}

function actionContractForPhase(
  phase: string,
  subStep?: string,
  publicSummary?: Record<string, unknown>,
  privateInfo?: Record<string, unknown>,
): string {
  switch (phase) {
    case 'SETUP':
      return '请输出合法 JSON：{"privateThought":"简短开场准备思考","publicSpeech":"一段简短盲态开场播报","action":{"type":"speak_only"}}'
    case 'TEAM_PROPOSAL': {
      const size = typeof publicSummary?.currentMissionSize === 'number' ? publicSummary.currentMissionSize : 2
      return `请输出合法 JSON：{"privateThought":"分析本轮选人动机与阵营推理","publicSpeech":"说明提议理由（建议不超过 ${PUBLIC_SPEECH_SOFT_LIMIT} 字）","action":{"type":"propose_team","team":[精确 ${size} 个不重复座位，从 ${AVALON_SEATS.join(', ')} 选择]}}`
    }
    case 'DISCUSSION':
      return `请输出合法 JSON：{"privateThought":"分析当前提议队伍与各人发言可信度","publicSpeech":"公开发言（必须非空，建议不超过 ${PUBLIC_SPEECH_SOFT_LIMIT} 字，硬上限 ${PUBLIC_SPEECH_HARD_LIMIT} 字）","action":{"type":"speak_only"}}`
    case 'TEAM_VOTE':
      return '请输出合法 JSON（注意：票仓已封闭，请独立做出组队投票）：{"privateThought":"分析为何同意或反对当前提议队伍","action":{"type":"vote","vote":"approve" 或 "reject"}}'
    case 'MISSION_EXECUTION':
      return '请输出合法 JSON（注意：出征票仓已封闭，蓝方只能投 success）：{"privateThought":"分析任务出牌策略","action":{"type":"mission","card":"success" 或 "fail"}}'
    case 'ASSASSINATION': {
      if (subStep === 'minion_advice') {
        return `请输出合法 JSON（爪牙刺杀建议）：{"privateThought":"判断哪名蓝方玩家最像梅林","publicSpeech":"给刺客的一句公开建议（建议不超过 ${PUBLIC_SPEECH_SOFT_LIMIT} 字）","action":{"type":"speak_only"}}`
      }
      const legalList = Array.isArray(privateInfo?.legalAssassinationTargets)
        ? (privateInfo.legalAssassinationTargets as string[])
        : Array.isArray(publicSummary?.legalAssassinationTargets)
          ? (publicSummary.legalAssassinationTargets as string[])
          : []
      const legalTargets = legalList.length > 0 ? legalList.join(', ') : '合法蓝方座位'
      return `请输出合法 JSON（刺客最终指认）：{"privateThought":"结合全程投票与发言锁定梅林","publicSpeech":"宣布刺杀目标与理由","action":{"type":"assassinate","targetSeat":"从 [${legalTargets}] 中选 1 个座位"}}`
    }
    default:
      return '{"privateThought":"...","publicSpeech":"...","action":{"type":"speak_only"}}'
  }
}

// design: avalon#inv.gm-blind
export function buildAvalonPrompts(
  phase: string,
  actorId: ActorId,
  scopedFeed: ScopedFeed,
  visibilitySlice: ModuleVisibilitySlice,
  retryError?: EngineError,
): PromptBundle {
  const pub = visibilitySlice.publicSummary
  const retryHint = retryError
    ? `\n\n【上一次输出被引擎拒绝，请修正后重试】错误码=${retryError.code}；原因=${retryError.message}`
    : ''

  if (actorId === 'gm') {
    // Blind GM prompt: before GAME_OVER, visibilitySlice.privateInfo is undefined (enforced by engine & module)
    const isTerminal = phase === 'GAME_OVER'
    const systemPrompt = [
      '你是 5 人极简阿瓦隆的盲态主持人（GM）。',
      isTerminal
        ? '对局已进入终局 GAME_OVER，现已为你解锁底牌与战绩汇总，请简洁总结对局结果。'
        : '严正规则：在 GAME_OVER 之前你处于完全盲态，不知道任何玩家的真实角色与暗投信息，只能依据公开状态做客观简短的局势引导，严禁编造或剧透隐藏身份。',
      '所有输出必须为单个合法 JSON 对象，禁止额外 Markdown 解释。',
    ].join('\n')

    const userPrompt = [
      `当前阶段：${phase}`,
      `公开状态摘要：${JSON.stringify(pub)}`,
      ...(visibilitySlice.privateInfo ? [`终局底牌公开：${JSON.stringify(visibilitySlice.privateInfo)}`] : []),
      `最近可见事件：\n${formatRecentFeed(scopedFeed)}`,
      actionContractForPhase(phase, typeof pub.assassinationSubStep === 'string' ? pub.assassinationSubStep : undefined, pub),
    ].join('\n\n') + retryHint

    return { systemPrompt, userPrompt }
  }

  const seatId = actorId as AvalonSeatId
  const persona = AVALON_AI_PERSONAS[seatId]
  const priv = visibilitySlice.privateInfo ?? {}
  const role = typeof priv.role === 'string' ? priv.role : 'unknown'
  const roleGuide = ROLE_BRIEF_ZH[role] ?? ''

  const systemPrompt = [
    persona.stylePrompt,
    '你正在参与一局 5 人极简阿瓦隆（3 蓝：梅林 + 2 忠臣 vs 2 红：刺客 + 1 爪牙；任务出征人数 [2, 3, 2, 3, 3]；连续 5 次否决红方直胜）。',
    roleGuide,
    `私密视野信息（严禁直接泄漏给未经授权的系统接口，但你在公开发言中可按阿瓦隆玩法策略性表水或伪装）：${JSON.stringify(priv)}`,
    '输出硬性规范：必须先在 privateThought 中进行隐藏推理，再在 publicSpeech 中输出克制简短的公开发言（建议 <= 180 字，引擎硬截断 300 字），并给出合法 action。只输出单个 JSON 对象。',
  ].join('\n')

  const subStep = typeof pub.assassinationSubStep === 'string' ? pub.assassinationSubStep : undefined
  const userPrompt = [
    `你的座位：${seatId}（${persona.displayName}）`,
    `当前阶段：${phase}`,
    `公开桌面状态：${JSON.stringify(pub)}`,
    `你可见的事件流（已由引擎按视野矩阵与封闭票仓裁剪）：\n${formatRecentFeed(scopedFeed)}`,
    actionContractForPhase(phase, subStep, pub, priv),
  ].join('\n\n') + retryHint

  return { systemPrompt, userPrompt }
}
