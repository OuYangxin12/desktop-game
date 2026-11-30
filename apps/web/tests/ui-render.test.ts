/**
 * Headless render checks for the browser application: every phase the player
 * can see must render without throwing and expose the expected controls.
 *
 * The real HTTP flow is covered by `matches.test.ts`; this file only guards the
 * view layer against template/render regressions.
 */

// design: avalon#r.local-web-play
// design: avalon#vr.e8-refresh

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { MatchView } from '../src/types.ts'
import { FakeNode, installFakeDom, textOf } from './fake-dom.ts'

interface AppModule {
  applyView(view: MatchView): void
  renderSettings(config: unknown): void
  collectSettingsPayload(): {
    profiles: Array<Record<string, unknown>>
    defaultProfileId: string
    roleOverrides: Record<string, string>
    credentials?: Record<string, string>
  }
  state: { view: MatchView | null }
}

const dom = installFakeDom()
let app: AppModule

before(async () => {
  app = (await import('../public/app.js')) as unknown as AppModule
})

after(() => {
  dom.restore()
})

function seat(seatId: string, overrides: Partial<MatchView['seats'][number]> = {}): MatchView['seats'][number] {
  return {
    seatId,
    displayName: `${seatId.replace('seat-', '')}号`,
    isHuman: seatId === 'seat-1',
    isLeader: seatId === 'seat-1',
    onMission: false,
    vote: null,
    missionCard: null,
    ...overrides,
  }
}

function baseView(overrides: Partial<MatchView> = {}): MatchView {
  return {
    matchId: 'm-test',
    gameId: 'avalon-5p-demo',
    status: 'AWAITING_HUMAN',
    phase: 'TEAM_PROPOSAL',
    questRound: 1,
    rejectStreak: 0,
    requiredTeamSize: 2,
    missionResults: [null, null, null, null, null],
    leaderSeatId: 'seat-1',
    seats: ['seat-1', 'seat-2', 'seat-3', 'seat-4', 'seat-5'].map((id) => seat(id)),
    feed: [
      { seq: 1, at: new Date().toISOString(), kind: 'gm', actorId: 'gm', text: '第 1 轮开始。' },
      { seq: 2, at: new Date().toISOString(), kind: 'speech', actorId: 'seat-2', text: '我先观察。' },
    ],
    proposal: null,
    ballot: null,
    human: {
      seatId: 'seat-1',
      role: 'merlin',
      roleLabel: '梅林',
      team: 'blue',
      knownSeats: ['seat-2'],
      canFailMission: false,
      assassinationTargets: [],
      canAdvise: false,
    },
    updatedAt: new Date().toISOString(),
    ...overrides,
  }
}

function byId(id: string): FakeNode {
  return dom.registry.get(id) as FakeNode
}

describe('browser view rendering', () => {
  it('renders the idle shell and then a five-seat table', () => {
    app.applyView(baseView())
    assert.equal(byId('seats').children.length, 5)
    assert.equal(byId('mission-track').children.length, 5)
    assert.match(textOf(byId('feed')), /第 1 轮开始/)
    assert.match(textOf(byId('identity')), /梅林/)
    assert.match(textOf(byId('vision')), /2 号/)
    assert.equal(byId('new-match').classList.contains('hidden'), true)
  })

  it('offers the team picker only to the human leader', () => {
    app.applyView(baseView())
    assert.match(textOf(byId('actions')), /提交出征队伍/)
    assert.match(textOf(byId('actions')), /你是队长/)

    app.applyView(baseView({ leaderSeatId: 'seat-3', seats: baseView().seats.map((entry) => ({ ...entry, isLeader: entry.seatId === 'seat-3' })) }))
    assert.match(textOf(byId('actions')), /等待 3号 提议队伍/)
  })

  it('renders discussion, vote and mission controls', () => {
    app.applyView(baseView({ phase: 'DISCUSSION' }))
    assert.match(textOf(byId('actions')), /公开发言/)
    assert.match(textOf(byId('actions')), /剩余 300 字/)

    app.applyView(baseView({ phase: 'TEAM_VOTE', ballot: { kind: 'team', open: true, submittedByHuman: false, revealed: null, aggregate: null } }))
    assert.match(textOf(byId('actions')), /同意/)
    assert.match(textOf(byId('actions')), /反对/)

    app.applyView(baseView({
      phase: 'MISSION_EXECUTION',
      proposal: { team: ['seat-1', 'seat-2'] },
      seats: baseView().seats.map((entry) => ({ ...entry, onMission: ['seat-1', 'seat-2'].includes(entry.seatId) })),
    }))
    assert.match(textOf(byId('actions')), /任务成功/)
    const failButton = byId('actions').querySelectorAll('button').find((node) => textOf(node) === '任务失败')
    assert.ok(failButton)
    assert.equal(failButton.disabled, true, 'blue must not be able to submit a fail card')
  })

  it('renders both assassination roles', () => {
    app.applyView(baseView({
      phase: 'ASSASSINATION',
      seats: baseView().seats.map((entry) => ({ ...entry, isLeader: false })),
      human: {
        seatId: 'seat-1',
        role: 'assassin',
        roleLabel: '刺客',
        team: 'red',
        knownSeats: ['seat-3'],
        canFailMission: false,
        assassinationTargets: ['seat-2', 'seat-4', 'seat-5'],
        canAdvise: false,
      },
    }))
    assert.match(textOf(byId('actions')), /指认/)
    assert.match(textOf(byId('actions')), /2号/)

    app.applyView(baseView({
      phase: 'ASSASSINATION',
      human: {
        seatId: 'seat-1',
        role: 'minion',
        roleLabel: '爪牙',
        team: 'red',
        knownSeats: ['seat-3'],
        canFailMission: false,
        assassinationTargets: [],
        canAdvise: true,
      },
    }))
    assert.match(textOf(byId('actions')), /提交建议/)
  })

  it('renders the technical pause banner and terminal reveal', () => {
    app.applyView(baseView({
      phase: 'PAUSED_TECH_ERROR',
      status: 'PAUSED_TECH_ERROR',
      paused: { reason: 'AI 连续输出失败', resumesLeft: 2 },
    }))
    assert.match(textOf(byId('banner')), /技术暂停/)
    assert.match(textOf(byId('actions')), /重试失败回合/)
    assert.match(textOf(byId('actions')), /结束并重开/)

    app.applyView(baseView({
      phase: 'GAME_OVER',
      status: 'COMPLETED',
      missionResults: ['success', 'success', 'success', null, null],
      terminal: {
        winner: 'blue',
        reason: '蓝方完成 3 轮任务且刺杀未命中',
        outcome: 'completed',
        roles: { 'seat-1': 'merlin', 'seat-2': 'assassin', 'seat-3': 'loyal_servant', 'seat-4': 'minion', 'seat-5': 'loyal_servant' },
        missionResults: ['success', 'success', 'success', null, null],
      },
    }))
    assert.equal(byId('terminal').classList.contains('hidden'), false)
    assert.match(textOf(byId('terminal')), /梅林/)
    assert.match(textOf(byId('terminal')), /再来一局/)
    assert.match(textOf(byId('mission-track')), /成功/)
  })

  it('renders an aborted technical terminal state', () => {
    app.applyView(baseView({
      phase: 'ABORTED_TECH_ERROR',
      status: 'ABORTED_TECH_ERROR',
      terminal: {
        winner: 'none',
        reason: '恢复次数耗尽',
        outcome: 'aborted_technical',
        roles: {},
        missionResults: [null, null, null, null, null],
      },
    }))
    assert.equal(byId('terminal').classList.contains('hidden'), false)
    assert.match(textOf(byId('terminal')), /技术中止/)
    assert.equal(byId('terminal').querySelectorAll('.role-line').length, 0, 'aborted matches reveal no roles')
  })

  it('keeps every rendered text free of private reasoning', () => {
    const texts = [
      textOf(byId('seats')),
      textOf(byId('feed')),
      textOf(byId('identity')),
      textOf(byId('vision')),
      textOf(byId('actions')),
      textOf(byId('terminal')),
    ].join('\n')
    assert.equal(texts.includes('privateThought'), false)
  })

  it('submits card apiKey input in collectSettingsPayload without letting empty bottom input drop it', () => {
    app.renderSettings({
      profiles: [{
        id: 'gateway-1',
        kind: 'openai-compatible',
        displayName: 'OpenCode Go',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        model: 'deepseek-v4.1-flash',
        apiKeyRef: 'AVALON_GATEWAY_KEY_1',
        maxTokens: null,
        timeoutMs: 60000,
        contextWindow: null,
        credential: { configured: true, hint: '••••old1' },
      }],
      defaultProfileId: 'gateway-1',
      roleOverrides: {},
      credentialRefs: ['AVALON_GATEWAY_KEY_1'],
      updatedAt: new Date().toISOString(),
    })

    const card = byId('profiles').querySelector('[data-profile-card="0"]')
    assert.ok(card)
    const cardApiKeyInput = card.querySelector('[data-field="apiKey"]')
    assert.ok(cardApiKeyInput)
    cardApiKeyInput.value = '  Bearer sk-card-new-9999  '

    const payload = app.collectSettingsPayload()
    assert.equal(payload.credentials?.AVALON_GATEWAY_KEY_1, 'Bearer sk-card-new-9999')

    const bottomInput = byId('credentials').querySelector('[data-cred-input="AVALON_GATEWAY_KEY_1"]')
    assert.ok(bottomInput)
    bottomInput.value = 'sk-bottom-override-1111'
    const payloadOverridden = app.collectSettingsPayload()
    assert.equal(payloadOverridden.credentials?.AVALON_GATEWAY_KEY_1, 'sk-bottom-override-1111')
  })
})
