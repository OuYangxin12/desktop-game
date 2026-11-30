/**
 * 阿瓦隆本地单人桌游前端（M1）。
 *
 * 纯 ES module，无构建依赖。所有数据都来自本地 `/api`，页面只负责渲染与
 * 提交人类行动；AI 私密思考从不进入本文件、接口或 localStorage。
 *
 * design: avalon#r.local-web-play
 */

const SEAT_IDS = ['seat-1', 'seat-2', 'seat-3', 'seat-4', 'seat-5']
const TEAM_SIZES = [2, 3, 2, 3, 3]
const SPEECH_LIMIT = 300
const ROLE_LABELS = { merlin: '梅林', loyal_servant: '忠臣', assassin: '刺客', minion: '爪牙' }
const PHASE_LABELS = {
  TEAM_PROPOSAL: '队长提议队伍',
  DISCUSSION: '公开发言',
  TEAM_VOTE: '组队投票',
  MISSION_EXECUTION: '任务执行',
  ASSASSINATION: '刺杀阶段',
  GAME_OVER: '终局',
  PAUSED_TECH_ERROR: '技术暂停',
  ABORTED_TECH_ERROR: '已中止',
  SETUP: '准备中',
}

const state = {
  view: null,
  config: null,
  pendingKey: null,
  sse: null,
  pollTimer: null,
  busy: false,
  lastUpdatedAt: null,
}

const $ = (id) => document.getElementById(id)

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = value
    else if (key === 'dataset') Object.assign(node.dataset, value)
    else if (key === 'disabled' || key === 'checked' || key === 'rows') node[key] = value
    else if (key === 'value') node.value = value === undefined || value === null ? '' : String(value)
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value)
    else if (value !== undefined && value !== null) node.setAttribute(key, String(value))
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

function seatName(view, seatId) {
  return view.seats.find((seat) => seat.seatId === seatId)?.displayName ?? seatId
}

async function api(path, options = {}) {
  const init = { method: options.method ?? 'GET', headers: {} }
  if (options.body !== undefined) {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }
  const response = await fetch(path, init)
  const text = await response.text()
  let payload = {}
  if (text.length > 0) {
    try { payload = JSON.parse(text) } catch { payload = { message: text } }
  }
  if (!response.ok) {
    const error = new Error(payload.message ?? `HTTP ${response.status}`)
    error.status = response.status
    error.payload = payload
    throw error
  }
  return payload
}

function setStatus(text, status) {
  const pill = $('status-pill')
  pill.textContent = text
  pill.dataset.status = status
}

function applyView(view) {
  state.view = view
  state.lastUpdatedAt = view.updatedAt
  localStorage.setItem('avalon.matchId', view.matchId)
  render()
}

function render() {
  const view = state.view
  $('new-match').classList.toggle('hidden', view !== null)
  if (view === null) {
    setStatus('未开始', 'idle')
    $('seats').replaceChildren()
    $('mission-track').replaceChildren()
    $('feed').replaceChildren()
    $('identity').replaceChildren()
    $('vision').replaceChildren()
    $('actions').replaceChildren()
    $('terminal').classList.add('hidden')
    $('banner').classList.add('hidden')
    return
  }

  const statusText = {
    AWAITING_HUMAN: '轮到你行动',
    AI_THINKING: 'AI 思考中',
    PAUSED_TECH_ERROR: '技术暂停',
    ABORTED_TECH_ERROR: '已中止',
    COMPLETED: '对局结束',
  }[view.status] ?? view.status
  setStatus(statusText, view.status)

  renderSeats(view)
  renderTrack(view)
  renderFeed(view)
  renderPrivate(view)
  renderTerminal(view)
  renderBanner(view)
  renderActions(view)
}

function renderSeats(view) {
  const nodes = view.seats.map((seat) => {
    const tags = []
    if (seat.seatId === view.human.seatId) tags.push(el('span', { class: 'tag human', text: '你' }))
    if (seat.isLeader) tags.push(el('span', { class: 'tag leader', text: '队长' }))
    if (seat.onMission) tags.push(el('span', { class: 'tag mission', text: '出征' }))
    if (seat.vote === 'approve') tags.push(el('span', { class: 'tag approve', text: '同意' }))
    if (seat.vote === 'reject') tags.push(el('span', { class: 'tag reject', text: '反对' }))
    return el('div', {
      class: `seat${seat.seatId === view.human.seatId ? ' is-human' : ''}${seat.isLeader ? ' is-leader' : ''}`,
      dataset: { seat: seat.seatId },
    },
    el('span', { class: 'seat-avatar', text: seat.seatId.replace('seat-', '') }),
    el('div', {},
      el('div', { class: 'seat-name', text: seat.displayName }),
      el('div', { class: 'seat-tags' }, tags),
    ),
    )
  })
  $('seats').replaceChildren(...nodes)
}

function renderTrack(view) {
  const nodes = TEAM_SIZES.map((size, index) => {
    const result = view.missionResults[index] ?? null
    const active = view.questRound === index + 1 && view.phase !== 'GAME_OVER' && view.phase !== 'PAUSED_TECH_ERROR'
    return el('li', {
      class: 'mission-step',
      dataset: { result: result ?? '', active: String(active) },
    },
    el('span', { class: 'size', text: String(size) }),
    el('span', { text: result === 'success' ? '成功' : result === 'fail' ? '失败' : `第${index + 1}轮` }),
    )
  })
  $('mission-track').replaceChildren(...nodes)
  $('team-size').textContent = String(view.requiredTeamSize)
  $('reject-streak').textContent = String(view.rejectStreak)
  $('quest-round').textContent = String(view.questRound)
}

function renderFeed(view) {
  const nodes = view.feed.slice(-120).map((entry) => {
    const who = entry.actorId === 'gm'
      ? 'GM'
      : entry.actorId === undefined
        ? '系统'
        : seatName(view, entry.actorId)
    return el('li', { class: 'feed-item', dataset: { kind: entry.kind } },
      el('div', { class: 'who', text: who }),
      el('div', { class: 'text', text: entry.text }),
    )
  })
  const feed = $('feed')
  const nearBottom = feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 40
  feed.replaceChildren(...nodes)
  if (nearBottom) feed.scrollTop = feed.scrollHeight
}

function renderPrivate(view) {
  const human = view.human
  $('identity').replaceChildren(
    el('div', { class: 'role-badge', dataset: { team: human.team } },
      el('strong', { text: `你是 ${human.seatId.replace('seat-', '')} 号` }),
      el('span', { text: `· ${human.roleLabel}` }),
    ),
    el('p', { class: 'muted', text: human.team === 'blue' ? '蓝方阵营：让任务成功，别让刺客认出梅林。' : '红方阵营：混入队伍、制造失败，或在刺杀阶段翻盘。' }),
  )

  const cards = []
  if (human.knownSeats.length > 0) {
    cards.push(el('div', { class: 'vision-card' },
      el('strong', { text: human.role === 'merlin' ? '你看到的红方座位' : '你的红方队友' }),
      el('div', { text: human.knownSeats.map((id) => `${id.replace('seat-', '')} 号`).join('、') }),
    ))
  } else {
    cards.push(el('div', { class: 'vision-card', text: '你只知道自己身份，没有额外视野。' }))
  }
  if (view.phase === 'MISSION_EXECUTION' && human.canFailMission) {
    cards.push(el('div', { class: 'vision-card', text: '你在出征队伍中：本阶段可以选择“任务失败”。' }))
  }
  if (human.assassinationTargets.length > 0) {
    cards.push(el('div', { class: 'vision-card' },
      el('strong', { text: '刺杀阶段：合法蓝方目标' }),
      el('div', { text: human.assassinationTargets.map((id) => `${id.replace('seat-', '')} 号`).join('、') }),
    ))
  }
  $('vision').replaceChildren(...cards)
}

function renderTerminal(view) {
  const terminal = $('terminal')
  if (view.terminal === undefined || view.terminal === null) {
    terminal.classList.add('hidden')
    return
  }
  const terminalView = view.terminal
  const children = [
    el('h3', { text: terminalView.outcome === 'aborted_technical' ? '技术中止' : '对局结束' }),
    el('p', { text: `${terminalView.winner === 'blue' ? '蓝方' : terminalView.winner === 'red' ? '红方' : '无胜负'} · ${terminalView.reason}` }),
  ]
  const roleIds = Object.keys(terminalView.roles)
  if (roleIds.length > 0) {
    children.push(el('div', { class: 'role-reveal' },
      ...roleIds.map((seatId) => el('div', {
        class: 'role-line',
        dataset: { team: ['assassin', 'minion'].includes(terminalView.roles[seatId]) ? 'red' : 'blue' },
      },
      el('span', { text: seatName(view, seatId) }),
      el('span', { text: ROLE_LABELS[terminalView.roles[seatId]] ?? terminalView.roles[seatId] }),
      )),
    ))
  }
  children.push(el('button', {
    class: 'btn primary',
    type: 'button',
    text: '再来一局',
    onclick: () => startMatch(),
  }))
  terminal.replaceChildren(...children)
  terminal.classList.remove('hidden')
}

function renderBanner(view) {
  const banner = $('banner')
  if (view.phase === 'PAUSED_TECH_ERROR') {
    banner.className = 'banner warn'
    banner.textContent = `技术暂停：${view.paused?.reason ?? 'AI 输出异常'}。可以重试失败回合（剩余 ${view.paused?.resumesLeft ?? 0} 次），或结束并重开。`
    banner.classList.remove('hidden')
    return
  }
  if (view.terminal?.outcome === 'aborted_technical') {
    banner.className = 'banner'
    banner.textContent = view.terminal.reason
    banner.classList.remove('hidden')
    return
  }
  banner.classList.add('hidden')
}

function actionShell(title, ...rows) {
  return el('div', {},
    el('div', { class: 'action-title', text: title }),
    el('div', { class: 'action-row' }, rows),
  )
}

function renderActions(view) {
  const container = $('actions')
  const human = view.human

  if (view.terminal !== undefined && view.terminal !== null) {
    container.replaceChildren()
    return
  }

  if (view.phase === 'PAUSED_TECH_ERROR') {
    container.replaceChildren(
      el('div', { class: 'action-row' },
        el('button', {
          class: 'btn primary', type: 'button', text: '重试失败回合',
          onclick: () => resumeMatch(),
        }),
        el('button', {
          class: 'btn danger', type: 'button', text: '结束并重开',
          onclick: () => abortMatch(),
        }),
      ),
    )
    return
  }

  if (view.phase === 'TEAM_PROPOSAL') {
    if (view.leaderSeatId !== human.seatId) {
      container.replaceChildren(el('p', { class: 'muted', text: `等待 ${seatName(view, view.leaderSeatId)} 提议队伍…` }))
      return
    }
    container.replaceChildren(teamPicker(view))
    return
  }

  if (view.phase === 'DISCUSSION') {
    container.replaceChildren(speechForm(view))
    return
  }

  if (view.phase === 'TEAM_VOTE') {
    container.replaceChildren(actionShell('组队投票（收齐后一次性公开票型）',
      el('button', { class: 'btn success', type: 'button', text: '同意', onclick: () => submit({ type: 'vote', vote: 'approve' }) }),
      el('button', { class: 'btn danger', type: 'button', text: '反对', onclick: () => submit({ type: 'vote', vote: 'reject' }) }),
    ))
    return
  }

  if (view.phase === 'MISSION_EXECUTION') {
    const onMission = view.proposal?.team.includes(human.seatId) ?? false
    if (!onMission) {
      container.replaceChildren(el('p', { class: 'muted', text: '你不在本轮出征队伍中，等待任务结果…' }))
      return
    }
    const failButton = el('button', {
      class: 'btn danger', type: 'button', text: '任务失败',
      disabled: !human.canFailMission,
      onclick: () => submit({ type: 'mission', card: 'fail' }),
    })
    container.replaceChildren(actionShell(
      human.canFailMission ? '私密提交任务牌（红方可选成功或失败）' : '私密提交任务牌（蓝方只能成功）',
      el('button', { class: 'btn success', type: 'button', text: '任务成功', onclick: () => submit({ type: 'mission', card: 'success' }) }),
      failButton,
    ))
    return
  }

  if (view.phase === 'ASSASSINATION') {
    if (human.role === 'assassin') {
      if (human.assassinationTargets.length === 0) {
        container.replaceChildren(el('p', { class: 'muted', text: '等待爪牙建议…' }))
        return
      }
      container.replaceChildren(actionShell('指认梅林（只能选蓝方座位）',
        ...human.assassinationTargets.map((seatId) => el('button', {
          class: 'btn danger', type: 'button', text: `指认 ${seatName(view, seatId)}`,
          onclick: () => submit({ type: 'assassinate', targetSeat: seatId }),
        })),
      ))
      return
    }
    if (human.role === 'minion' && human.canAdvise) {
      container.replaceChildren(minionAdviceForm())
      return
    }
    container.replaceChildren(el('p', { class: 'muted', text: '刺杀阶段：等待刺客指认…' }))
    return
  }

  container.replaceChildren()
}

function teamPicker(view) {
  const required = view.requiredTeamSize
  const selected = new Set()
  const counter = el('span', { class: 'counter', text: `已选 0/${required}` })
  const submitButton = el('button', {
    class: 'btn primary', type: 'button', text: '提交出征队伍', disabled: true,
    onclick: () => {
      if (selected.size !== required) return
      submit({ type: 'propose_team', team: [...selected] })
    },
  })
  const boxes = view.seats.map((seat) => {
    const input = el('input', { type: 'checkbox', value: seat.seatId })
    input.addEventListener('change', () => {
      if (input.checked) {
        if (selected.size >= required) { input.checked = false; return }
        selected.add(seat.seatId)
      } else {
        selected.delete(seat.seatId)
      }
      counter.textContent = `已选 ${selected.size}/${required}`
      submitButton.disabled = selected.size !== required
    })
    return el('label', { class: 'check' }, input, el('span', { text: `${seat.displayName}${seat.isHuman ? '（你）' : ''}` }))
  })
  return el('div', {},
    el('div', { class: 'action-title', text: `你是队长：选择 ${required} 人出征（不能重复）` }),
    el('div', { class: 'team-picker' }, ...boxes),
    el('div', { class: 'action-row' }, counter, submitButton),
  )
}

function speechForm() {
  const textarea = el('textarea', { class: 'input', rows: '3', maxlength: String(SPEECH_LIMIT), placeholder: '公开发言（最多 300 字）' })
  const counter = el('span', { class: 'counter', text: `剩余 ${SPEECH_LIMIT} 字` })
  textarea.addEventListener('input', () => {
    const used = Array.from(textarea.value).length
    counter.textContent = used > SPEECH_LIMIT ? `超出 ${used - SPEECH_LIMIT} 字` : `剩余 ${SPEECH_LIMIT - used} 字`
  })
  return el('div', {},
    el('div', { class: 'action-title', text: '公开发言：所有玩家都会看到' }),
    textarea,
    el('div', { class: 'action-row' }, counter,
      el('button', {
        class: 'btn primary', type: 'button', text: '发言',
        onclick: () => {
          const text = textarea.value.trim()
          if (text.length === 0) return
          const points = Array.from(text)
          submit({ type: 'speak', text: points.slice(0, SPEECH_LIMIT).join('') }, points.slice(0, SPEECH_LIMIT).join(''))
        },
      }),
    ),
  )
}

function minionAdviceForm() {
  const textarea = el('textarea', { class: 'input', rows: '3', maxlength: String(SPEECH_LIMIT), placeholder: '给刺客的公开建议（仅一次）' })
  return el('div', {},
    el('div', { class: 'action-title', text: '你是爪牙：给刺客一次公开建议' }),
    textarea,
    el('div', { class: 'action-row' },
      el('button', {
        class: 'btn primary', type: 'button', text: '提交建议',
        onclick: () => {
          const text = textarea.value.trim()
          if (text.length === 0) return
          submit({ type: 'advise', text }, text)
        },
      }),
    ),
  )
}

function setBusy(busy) {
  state.busy = busy
  document.body.dataset.busy = busy ? 'true' : 'false'
}

async function submit(action, publicSpeech) {
  if (state.busy || state.view === null) return
  if (state.pendingKey === null) state.pendingKey = crypto.randomUUID()
  const key = state.pendingKey
  setBusy(true)
  try {
    const payload = await api(`/api/matches/${state.view.matchId}/action`, {
      method: 'POST',
      body: { action, ...(publicSpeech === undefined ? {} : { publicSpeech }), idempotencyKey: key },
    })
    state.pendingKey = null
    applyView(payload.view)
  } catch (error) {
    showActionError(error)
  } finally {
    setBusy(false)
  }
}

function showActionError(error) {
  const container = $('actions')
  if (container === null) return
  const message = error.payload?.message ?? error.message ?? '操作失败'
  const existing = container.querySelector('.action-error')
  if (existing !== null) existing.remove()
  const node = el('p', { class: 'banner', text: `操作被拒绝：${message}（可以修改后重新提交）` })
  node.classList.add('action-error')
  container.append(node)
}

async function startMatch() {
  try {
    const payload = await api('/api/matches', { method: 'POST', body: {} })
    state.pendingKey = null
    applyView(payload.view)
    connectEvents(payload.view.matchId)
  } catch (error) {
    if (error.payload?.code === 'ERR_MODEL_CONFIG_NOT_READY') {
      const issues = (error.payload.errors ?? []).map((issue) => `${issue.code}: ${issue.message}`).join('；')
      alert(`先完成模型设置再开始对局。\n${issues}`)
      openSettings()
      return
    }
    alert(`开始对局失败：${error.payload?.message ?? error.message}`)
  }
}

async function resumeMatch() {
  if (state.view === null) return
  try {
    const payload = await api(`/api/matches/${state.view.matchId}/resume`, { method: 'POST', body: {} })
    applyView(payload.view)
  } catch (error) {
    alert(`恢复失败：${error.payload?.message ?? error.message}`)
  }
}

async function abortMatch() {
  if (state.view === null) return
  if (!confirm('结束本局并放弃当前进度？')) return
  try {
    const payload = await api(`/api/matches/${state.view.matchId}/abort`, { method: 'POST', body: { reason: '用户结束本局' } })
    applyView(payload.view)
  } catch (error) {
    alert(`结束对局失败：${error.payload?.message ?? error.message}`)
  }
}

function disconnectEvents() {
  if (state.sse !== null) {
    state.sse.close()
    state.sse = null
  }
  if (state.pollTimer !== null) {
    clearInterval(state.pollTimer)
    state.pollTimer = null
  }
}

function connectEvents(matchId) {
  disconnectEvents()
  try {
    const source = new EventSource(`/api/matches/${matchId}/events`)
    state.sse = source
    source.addEventListener('snapshot', (event) => applyView(JSON.parse(event.data)))
    source.addEventListener('update', (event) => applyView(JSON.parse(event.data)))
    source.addEventListener('error', () => {
      startPolling(matchId)
    })
  } catch {
    startPolling(matchId)
  }
}

function startPolling(matchId) {
  if (state.pollTimer !== null) return
  state.pollTimer = setInterval(async () => {
    try {
      const payload = await api(`/api/matches/${matchId}`)
      if (payload.view.updatedAt !== state.lastUpdatedAt) applyView(payload.view)
    } catch {
      clearInterval(state.pollTimer)
      state.pollTimer = null
    }
  }, 2000)
}

function requestedMatchId() {
  try {
    return new URLSearchParams(globalThis.location?.search ?? '').get('match')
  } catch {
    return null
  }
}

async function restoreMatch() {
  const matchId = requestedMatchId() ?? localStorage.getItem('avalon.matchId')
  if (matchId === null) {
    render()
    return
  }
  try {
    const payload = await api(`/api/matches/${matchId}`)
    applyView(payload.view)
    connectEvents(matchId)
  } catch {
    localStorage.removeItem('avalon.matchId')
    render()
  }
}

// ---------------------------------------------------------------------------
// Model settings
// ---------------------------------------------------------------------------

function openSettings() {
  const dialog = $('settings')
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
  loadSettings()
}

function closeSettings() {
  const dialog = $('settings')
  if (typeof dialog.close === 'function') dialog.close()
  else dialog.removeAttribute('open')
}

async function loadSettings() {
  try {
    const config = await api('/api/model-config')
    state.config = config
    renderSettings(config)
  } catch (error) {
    setSettingsOutput(`读取模型设置失败：${error.message}`, 'err')
  }
}

function setSettingsOutput(text, tone) {
  const output = $('settings-output')
  output.replaceChildren(el('span', { class: tone ?? '', text }))
}

function profileTemplate(profile) {
  return {
    id: profile?.id ?? `profile-${Date.now().toString(36)}`,
    kind: profile?.kind ?? 'openai-compatible',
    displayName: profile?.displayName ?? '',
    baseUrl: profile?.baseUrl ?? '',
    model: profile?.model ?? '',
    apiKeyRef: profile?.apiKeyRef ?? 'AVALON_MODEL_KEY',
    maxTokens: profile?.maxTokens ?? '',
    timeoutMs: profile?.timeoutMs ?? '',
    contextWindow: profile?.contextWindow ?? '',
    credential: profile?.credential ?? { configured: false, hint: null },
  }
}

function renderSettings(config) {
  state.config = config
  const profiles = config.profiles.map(profileTemplate)
  renderProfileCards(profiles)
  renderDefaults(config, profiles)
  renderCredentials(profiles)
  const status = $('settings-status')
  status.textContent = config.profiles.length === 0
    ? '还没有配置模型。建议先添加一个 DeepSeek 官方档案或一套 OpenAI 兼容网关。'
    : `已保存 ${config.profiles.length} 个档案，默认模型：${config.defaultProfileId ?? '未设置'}。`
}

function readProfileCards() {
  return [...document.querySelectorAll('[data-profile-card]')].map((card) => {
    const read = (name) => String(card.querySelector(`[data-field="${name}"]`)?.value ?? '').trim()
    return {
      id: read('id'),
      kind: read('kind'),
      displayName: read('displayName'),
      baseUrl: read('baseUrl'),
      model: read('model'),
      apiKeyRef: read('apiKeyRef'),
      maxTokens: read('maxTokens'),
      timeoutMs: read('timeoutMs'),
      contextWindow: read('contextWindow'),
      apiKey: read('apiKey'),
      credential: {
        configured: card.querySelector('[data-cred-configured]')?.value === 'true',
        hint: card.querySelector('[data-field="apiKey"]').dataset.hint ?? null,
      },
    }
  })
}

function renderProfileCards(profiles) {
  const container = $('profiles')
  if (profiles.length === 0) {
    container.replaceChildren(el('p', { class: 'muted', text: '暂无模型档案。' }))
    return
  }
  container.replaceChildren(...profiles.map((profile, index) => profileCard(profile, index)))
}

function field(label, name, value, type = 'text', placeholder = '') {
  return el('label', { class: 'field' },
    el('span', { text: label }),
    el('input', { class: 'input', type, 'data-field': name, value: value ?? '', placeholder }),
  )
}

function profileCard(profile, index) {
  const credentialInput = el('input', {
    class: 'input', type: 'password', 'data-field': 'apiKey', placeholder: profile.credential.configured ? `已配置 ${profile.credential.hint ?? ''}，留空不修改` : '输入 API Key（只写不读）',
    autocomplete: 'off',
  })
  credentialInput.dataset.hint = profile.credential.hint ?? ''
  const card = el('div', { class: 'profile-card', 'data-profile-card': String(index) },
    el('div', { class: 'profile-head' },
      el('strong', { text: `档案 ${index + 1}` }),
      el('button', {
        class: 'btn ghost', type: 'button', text: '删除',
        onclick: () => {
          const current = readProfileCards()
          current.splice(index, 1)
          renderProfileCards(current)
          renderDefaults(state.config ?? { profiles: [], defaultProfileId: null, roleOverrides: {} }, current)
          renderCredentials(current)
        },
      }),
    ),
    el('div', { class: 'profile-grid' },
      field('档案 ID', 'id', profile.id),
      labelSelect('协议', 'kind', profile.kind, [
        ['openai-compatible', 'OpenAI 兼容网关'],
        ['deepseek-official', 'DeepSeek 官方 Messages'],
      ]),
      field('显示名称', 'displayName', profile.displayName, 'text', '例如：本地 Qwen'),
      field('Base URL（API 根路径，如 .../v1）', 'baseUrl', profile.baseUrl, 'text', 'https://api.example.com/v1（不含 /chat/completions）'),
      field('模型名', 'model', profile.model, 'text', 'qwen3-32b'),
      field('凭据引用名', 'apiKeyRef', profile.apiKeyRef, 'text', 'AVALON_MODEL_KEY'),
      field('maxTokens', 'maxTokens', profile.maxTokens, 'number', '留空不限（推理模型建议 >= 4096）'),
      field('timeoutMs', 'timeoutMs', profile.timeoutMs, 'number'),
      field('contextWindow', 'contextWindow', profile.contextWindow, 'number'),
    ),
    el('div', { class: 'field' },
      el('span', { text: 'API Key' }),
      credentialInput,
    ),
  )
  return card
}

function labelSelect(label, name, value, options) {
  const select = el('select', { class: 'input', 'data-field': name },
    ...options.map(([optionValue, optionLabel]) => el('option', { value: optionValue, text: optionLabel })),
  )
  select.value = value
  return el('label', { class: 'field' }, el('span', { text: label }), select)
}

function renderDefaults(config, profiles) {
  const options = profiles.map((profile) => [profile.id, profile.displayName || profile.id])
  const defaultSelect = $('default-profile')
  defaultSelect.replaceChildren(
    el('option', { value: '', text: '未设置' }),
    ...options.map(([value, label]) => el('option', { value, text: label })),
  )
  defaultSelect.value = config.defaultProfileId ?? ''

  const roles = ['gm', ...SEAT_IDS]
  const roleNames = { gm: 'GM', 'seat-1': '1 号位', 'seat-2': '2 号位', 'seat-3': '3 号位', 'seat-4': '4 号位', 'seat-5': '5 号位' }
  const container = $('role-overrides')
  container.replaceChildren(...roles.map((role) => {
    const select = el('select', { class: 'input', 'data-role': role },
      el('option', { value: '', text: '跟随默认' }),
      ...options.map(([value, label]) => el('option', { value, text: label })),
    )
    select.value = config.roleOverrides?.[role] ?? ''
    return el('label', { class: 'field' }, el('span', { text: roleNames[role] }), select)
  }))
}

function renderCredentials(profiles) {
  const container = $('credentials')
  const refs = [...new Set(profiles.map((profile) => profile.apiKeyRef).filter((ref) => ref.length > 0))]
  if (refs.length === 0) {
    container.replaceChildren(el('p', { class: 'muted', text: '先在档案里填写凭据引用名。' }))
    return
  }
  container.replaceChildren(...refs.map((ref) => {
    const profile = profiles.find((candidate) => candidate.apiKeyRef === ref)
    const hint = profile?.credential?.hint
    const configured = profile?.credential?.configured === true
    return el('div', { class: 'cred-row', 'data-cred-ref': ref },
      el('div', {},
        el('strong', { text: ref }),
        el('div', { class: 'cred-hint', text: configured ? `已配置 ${hint ?? ''}` : '未配置' }),
      ),
      el('input', { class: 'input', type: 'password', 'data-cred-input': ref, placeholder: '输入新密钥（只写不读）', autocomplete: 'off' }),
      el('span', { class: 'cred-hint', text: configured ? '可覆盖' : '必填' }),
    )
  }))
}

function collectSettingsPayload() {
  const cards = readProfileCards()
  const profiles = cards.map((profile) => ({
    id: profile.id,
    kind: profile.kind,
    ...(profile.displayName.length > 0 ? { displayName: profile.displayName } : {}),
    baseUrl: profile.baseUrl,
    model: profile.model,
    apiKeyRef: profile.apiKeyRef,
    ...(profile.maxTokens !== '' ? { maxTokens: Number(profile.maxTokens) } : {}),
    ...(profile.timeoutMs !== '' ? { timeoutMs: Number(profile.timeoutMs) } : {}),
    ...(profile.contextWindow !== '' ? { contextWindow: Number(profile.contextWindow) } : {}),
  }))
  const roleOverrides = {}
  document.querySelectorAll('#role-overrides [data-role]').forEach((select) => {
    if (select.value !== '') roleOverrides[select.dataset.role] = select.value
  })
  const credentials = {}
  for (const profile of cards) {
    if (profile.apiKeyRef.length > 0 && profile.apiKey.length > 0) {
      credentials[profile.apiKeyRef] = profile.apiKey
    }
  }
  document.querySelectorAll('[data-cred-input]').forEach((input) => {
    const ref = input.dataset.credInput
    const value = input.value.trim()
    if (ref && value.length > 0) credentials[ref] = value
  })
  return {
    profiles,
    defaultProfileId: $('default-profile').value,
    roleOverrides,
    ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
  }
}

function renderIssues(validation) {
  const parts = []
  for (const issue of validation.errors ?? []) parts.push(`错误 ${issue.code}：${issue.message}${issue.hint ? `（${issue.hint}）` : ''}`)
  for (const warning of validation.warnings ?? []) parts.push(`提示 ${warning.code}：${warning.message}`)
  const tone = (validation.errors ?? []).length > 0 ? 'err' : (validation.warnings ?? []).length > 0 ? 'warn' : 'ok'
  const text = parts.length === 0 ? '校验通过。' : parts.join('\n')
  const output = $('settings-output')
  output.replaceChildren(el('span', { class: tone, text }))
}

async function validateSettings() {
  try {
    const validation = await api('/api/model-config/validate', { method: 'POST', body: collectSettingsPayload() })
    renderIssues(validation)
  } catch (error) {
    setSettingsOutput(`校验失败：${error.payload?.message ?? error.message}`, 'err')
  }
}

async function saveSettings(event) {
  event.preventDefault()
  try {
    const payload = collectSettingsPayload()
    const result = await api('/api/model-config', { method: 'PUT', body: payload })
    renderSettings(result.config)
    if ((result.validation.errors ?? []).length > 0) {
      renderIssues(result.validation)
    } else if ((result.validation.warnings ?? []).length > 0) {
      renderIssues(result.validation)
    } else {
      setSettingsOutput('模型设置已保存，密钥写入本地受保护凭据库。', 'ok')
    }
  } catch (error) {
    const issues = error.payload?.errors ?? []
    if (issues.length > 0) renderIssues({ ok: false, errors: issues, warnings: [] })
    else setSettingsOutput(`保存失败：${error.payload?.message ?? error.message}`, 'err')
  }
}

function addProfile() {
  const kind = $('new-profile-kind').value
  const profiles = readProfileCards()
  profiles.push(profileTemplate({
    kind,
    id: kind === 'deepseek-official' ? 'deepseek-official' : `gateway-${profiles.length + 1}`,
    displayName: kind === 'deepseek-official' ? 'DeepSeek 官方' : 'OpenAI 兼容网关',
    baseUrl: kind === 'deepseek-official' ? 'https://api.deepseek.com/anthropic' : 'http://127.0.0.1:8000/v1',
    model: kind === 'deepseek-official' ? 'deepseek-v4-flash' : 'qwen3-32b',
    apiKeyRef: kind === 'deepseek-official' ? 'AVALON_DEEPSEEK_KEY' : `AVALON_GATEWAY_KEY_${profiles.length + 1}`,
  }))
  renderProfileCards(profiles)
  renderDefaults(state.config ?? { profiles: [], defaultProfileId: null, roleOverrides: {} }, profiles)
  renderCredentials(profiles)
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

$('start-match').addEventListener('click', () => { void startMatch() })
$('open-settings').addEventListener('click', () => openSettings())
$('close-settings').addEventListener('click', () => closeSettings())
$('add-profile').addEventListener('click', () => addProfile())
$('validate-config').addEventListener('click', () => { void validateSettings() })
$('settings-form').addEventListener('submit', (event) => { void saveSettings(event) })

void restoreMatch()

// 供无头渲染自测使用；浏览器中这些导出不影响页面行为。
export { applyView, render, state, renderSettings, collectSettingsPayload }
