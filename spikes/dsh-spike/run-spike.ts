/**
 * wp.0-dsh-spike runner:
 * - Verifies isolated Node 24.22.3 + DSH execution using explicit minimal env allowlist
 * - Never traverses or reads host ~/.dsh (system-level zero-read is audited via strace)
 * - Compares Mode A (single DSH subprocess + per-session Cordis plugin) vs
 *   Mode B (multi-instance DSH subprocesses, 1 per role)
 * - Verifies llm-deepseek-api-key + llm-pi-ai custom model routing
 * - Executes minimal 1 blind GM + 2 AI Avalon flow & captures latency/token/memory baselines
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DeepSeekHarness } from '../../deepseek-harness/packages/sdk/client/src/index.ts'
import { startDualMockLlmServer, type CapturedLlmRequest } from './mock-llm.ts'

const SAFE_MINIMAL_PATH = '/home/oyx/.nvm/versions/node/v24.22.3/bin:/usr/local/bin:/usr/bin:/bin'

function readRssKb(pid: number | undefined): number | null {
  if (!pid) return null
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(status)
    return match ? Number(match[1]) : null
  } catch {
    return null
  }
}

function collectJsonlFiles(dir: string): string[] {
  const files: string[] = []
  if (!existsSync(dir)) return files
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.jsonl')) files.push(full)
    }
  }
  walk(dir)
  return files
}

function extractSystemText(req: CapturedLlmRequest): string {
  if (req.protocol === 'anthropic-messages') {
    const sys = req.body.system
    if (typeof sys === 'string') return sys
    if (Array.isArray(sys)) {
      return sys.map((b: any) => (typeof b?.text === 'string' ? b.text : JSON.stringify(b))).join('\n')
    }
    return ''
  }
  const msgs = Array.isArray(req.body.messages) ? req.body.messages : []
  return msgs
    .filter((m: any) => m?.role === 'system')
    .map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n')
}

function extractAllText(req: CapturedLlmRequest): string {
  return JSON.stringify(req.body)
}

function extractTokenUsage(events: any[]): { inputTokens: number; outputTokens: number } {
  let inputTokens = 0
  let outputTokens = 0
  for (const ev of events) {
    if (ev?.type === 'assistant/message' && ev?.data?.usage) {
      inputTokens += Number(ev.data.usage.inputTokens ?? ev.data.usage.input ?? 0)
      outputTokens += Number(ev.data.usage.outputTokens ?? ev.data.usage.output ?? 0)
    }
  }
  return { inputTokens, outputTokens }
}

const PATCH_PATH = resolve('/home/oyx/proj/desktop-game/spikes/dsh-spike/avalon-patch.cordis.yml')
const MODE_A_PATCH_PATH = resolve('/home/oyx/proj/desktop-game/spikes/dsh-spike/avalon-mode-a.cordis.yml')

const GM_PROMPT = 'ROLE_PROMPT_GM: 你是阿瓦隆盲态主持人GM，终局前绝不掌握底牌，只做公开局势播报与节奏引导。'
const MERLIN_PROMPT = 'ROLE_PROMPT_SEAT1_MERLIN: 你是1号位AI玩家，真实身份为梅林（蓝方）。仅根据你的私密视野与公屏信息发言决策。'
const ASSASSIN_PROMPT = 'ROLE_PROMPT_SEAT2_ASSASSIN: 你是2号位AI玩家，真实身份为刺客（红方）。谨慎隐藏身份并在发言阶段带偏蓝方推理。'

const SECRET_DEEPSEEK = 'SPIKE_SECRET_DEEPSEEK_KEY_DO_NOT_LOG_001'
const SECRET_ALPHA = 'SPIKE_SECRET_ALPHA_KEY_DO_NOT_LOG_002'
const SECRET_BETA = 'SPIKE_SECRET_BETA_KEY_DO_NOT_LOG_003'

async function main() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'avalon-dsh-spike-'))
  const isolatedHomeA = join(tempRoot, 'isolated-home-a')
  mkdirSync(isolatedHomeA, { recursive: true })

  const mock = await startDualMockLlmServer((req) => {
    const sys = extractSystemText(req)
    if (sys.includes('ROLE_PROMPT_GM')) {
      return {
        text: '【GM播报】5人阿瓦隆第1轮开始，请1号队长提议2人出征队伍。',
        inputTokens: 110,
        outputTokens: 32,
      }
    }
    if (sys.includes('ROLE_PROMPT_SEAT1_MERLIN')) {
      return {
        text: JSON.stringify({
          privateThought: 'SECRET_THOUGHT_MERLIN: 我看到2号是红方，暂时不能直接暴露。',
          publicSpeech: '我是1号，先提议1号和3号出征试探一轮。',
          action: { type: 'propose_team', team: ['seat-1', 'seat-3'] },
        }),
        inputTokens: 165,
        outputTokens: 58,
      }
    }
    if (sys.includes('ROLE_PROMPT_SEAT2_ASSASSIN')) {
      return {
        text: JSON.stringify({
          privateThought: 'SECRET_THOUGHT_ASSASSIN: 1号提1和3很稳，我先附和再找机会混车。',
          publicSpeech: '同意先看1号和3号的表现，但后面轮次我希望能上车验证。',
          action: { type: 'speak_only' },
        }),
        inputTokens: 158,
        outputTokens: 52,
      }
    }
    return { text: '{"error":"unexpected_prompt"}', inputTokens: 50, outputTokens: 10 }
  })

  try {
    // =========================================================================
    // Mode A: Single DSH subprocess + custom Cordis plugin (--patch)
    // =========================================================================
    const modeAHome = join(tempRoot, 'mode-a-dsh-home')
    const modeAConfigPath = join(tempRoot, 'mode-a-sessions.json')
    mkdirSync(modeAHome, { recursive: true })
    writeFileSync(
      modeAConfigPath,
      JSON.stringify(
        {
          'gm-session': {
            systemPrompt: GM_PROMPT,
            suppressRuntimeContext: true,
            provider: 'deepseek-official',
            model: 'deepseek-v4-flash',
          },
          'seat-1-session': {
            systemPrompt: MERLIN_PROMPT,
            suppressRuntimeContext: true,
            provider: 'openai-compat-alpha',
            model: 'alpha-model',
          },
          'seat-2-session': {
            systemPrompt: ASSASSIN_PROMPT,
            suppressRuntimeContext: true,
            provider: 'openai-compat-beta',
            model: 'beta-model',
          },
        },
        null,
        2,
      ),
    )

    const modeAStart = performance.now()
    const harnessA = new DeepSeekHarness({
      profile: 'sdk-minimal',
      dshHome: modeAHome,
      cwd: '/home/oyx/proj/desktop-game',
      patches: [PATCH_PATH, MODE_A_PATCH_PATH],
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      initializeTimeoutMs: 30_000,
      env: {
        PATH: SAFE_MINIMAL_PATH,
        HOME: isolatedHomeA,
        TMPDIR: tempRoot,
        AVALON_SESSION_CONFIG_PATH: modeAConfigPath,
        SPIKE_DEEPSEEK_API_KEY: SECRET_DEEPSEEK,
        SPIKE_DEEPSEEK_BASE_URL: mock.messagesUrl,
        SPIKE_ALPHA_API_KEY: SECRET_ALPHA,
        SPIKE_ALPHA_BASE_URL: mock.openaiV1Url,
        SPIKE_BETA_API_KEY: SECRET_BETA,
        SPIKE_BETA_BASE_URL: mock.openaiV1Url,
      },
    })
    await harnessA.start()
    const modeABootMs = performance.now() - modeAStart

    const childPidA = (harnessA.client as any).child?.pid as number | undefined
    const gmT0 = performance.now()
    const gmResA = await harnessA.run(
      '【公开状态】第1轮 SETUP->TEAM_PROPOSAL，当前队长：seat-1，本轮出征人数：2。请进行简短开场播报。',
      { sessionId: 'gm-session' },
    )
    const gmMsA = performance.now() - gmT0

    const s1T0 = performance.now()
    const s1ResA = await harnessA.run(
      '【私密视野】你的角色=merlin，已知红方座位=[seat-2]。【公开状态】第1轮队长seat-1请提议2人队伍并输出JSON。',
      { sessionId: 'seat-1-session' },
    )
    const s1MsA = performance.now() - s1T0

    const s2T0 = performance.now()
    const s2ResA = await harnessA.run(
      `【私密视野】你的角色=assassin，红方队友=[]。【公开发言】seat-1说：我提议seat-1和seat-3出征。请输出JSON表态。`,
      { sessionId: 'seat-2-session' },
    )
    const s2MsA = performance.now() - s2T0

    const modeARssKb = readRssKb(childPidA)
    await harnessA.close()
    const modeARequests = mock.requests.splice(0)

    // =========================================================================
    // Mode B: Multi-instance DSH subprocesses (1 process per role)
    // =========================================================================
    const modeBSpecs = [
      {
        role: 'gm',
        home: join(tempRoot, 'mode-b-gm'),
        prompt: GM_PROMPT,
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
        input: '【公开状态】第1轮 SETUP->TEAM_PROPOSAL，当前队长：seat-1，本轮出征人数：2。请进行简短开场播报。',
      },
      {
        role: 'seat-1',
        home: join(tempRoot, 'mode-b-seat1'),
        prompt: MERLIN_PROMPT,
        provider: 'openai-compat-alpha',
        model: 'alpha-model',
        input: '【私密视野】你的角色=merlin，已知红方座位=[seat-2]。【公开状态】第1轮队长seat-1请提议2人队伍并输出JSON。',
      },
      {
        role: 'seat-2',
        home: join(tempRoot, 'mode-b-seat2'),
        prompt: ASSASSIN_PROMPT,
        provider: 'openai-compat-beta',
        model: 'beta-model',
        input: '【私密视野】你的角色=assassin，红方队友=[]。【公开发言】seat-1说：我提议seat-1和seat-3出征。请输出JSON表态。',
      },
    ]

    const modeBBootStart = performance.now()
    const modeBHarnesses = modeBSpecs.map((spec) => {
      mkdirSync(spec.home, { recursive: true })
      const isolatedHomeB = join(tempRoot, `isolated-home-b-${spec.role}`)
      mkdirSync(isolatedHomeB, { recursive: true })
      return new DeepSeekHarness({
        profile: 'sdk-minimal',
        dshHome: spec.home,
        cwd: '/home/oyx/proj/desktop-game',
        patches: [PATCH_PATH],
        provider: spec.provider,
        model: spec.model,
        initializeTimeoutMs: 30_000,
        env: {
          PATH: SAFE_MINIMAL_PATH,
          HOME: isolatedHomeB,
          TMPDIR: tempRoot,
          DSH_SYSTEM_PROMPT: spec.prompt,
          SPIKE_DEEPSEEK_API_KEY: SECRET_DEEPSEEK,
          SPIKE_DEEPSEEK_BASE_URL: mock.messagesUrl,
          SPIKE_ALPHA_API_KEY: SECRET_ALPHA,
          SPIKE_ALPHA_BASE_URL: mock.openaiV1Url,
          SPIKE_BETA_API_KEY: SECRET_BETA,
          SPIKE_BETA_BASE_URL: mock.openaiV1Url,
        },
      })
    })
    await Promise.all(modeBHarnesses.map((h) => h.start()))
    const modeBParallelBootMs = performance.now() - modeBBootStart

    const modeBRssKbs = modeBHarnesses.map((h) => readRssKb((h.client as any).child?.pid as number | undefined))
    const modeBTurnMs: number[] = []
    const modeBResults = []
    for (let i = 0; i < modeBHarnesses.length; i++) {
      const t0 = performance.now()
      const res = await modeBHarnesses[i]!.run(modeBSpecs[i]!.input, { sessionId: `${modeBSpecs[i]!.role}-session` })
      modeBTurnMs.push(performance.now() - t0)
      modeBResults.push(res)
    }
    await Promise.all(modeBHarnesses.map((h) => h.close()))
    const modeBRequests = mock.requests.splice(0)

    // =========================================================================
    // Assertions & Security Checks
    // =========================================================================
    const isolatedHomeDotDshCreated =
      existsSync(join(isolatedHomeA, '.dsh')) ||
      modeBSpecs.some((spec) => existsSync(join(tempRoot, `isolated-home-b-${spec.role}`, '.dsh')))

    const allJsonlFiles = collectJsonlFiles(tempRoot)
    const secretHits: string[] = []
    for (const file of allJsonlFiles) {
      const content = readFileSync(file, 'utf8')
      for (const secret of [SECRET_DEEPSEEK, SECRET_ALPHA, SECRET_BETA]) {
        if (content.includes(secret)) secretHits.push(`${file}:${secret}`)
      }
    }

    const reqGmA = modeARequests[0]
    const reqS1A = modeARequests[1]
    const reqS2A = modeARequests[2]

    const assertions = {
      isolatedHomeDotDshUnused: !isolatedHomeDotDshCreated,
      zeroSecretInLogs: secretHits.length === 0,
      modeA_received3Requests: modeARequests.length === 3,
      modeA_zeroToolsExposed: modeARequests.length === 3 && modeARequests.every((r) => !Array.isArray(r.body.tools) || r.body.tools.length === 0),
      modeA_promptIsolation:
        !!reqGmA && !!reqS1A && !!reqS2A &&
        extractSystemText(reqGmA).includes('ROLE_PROMPT_GM') &&
        !extractSystemText(reqGmA).includes('ROLE_PROMPT_SEAT1_MERLIN') &&
        extractSystemText(reqS1A).includes('ROLE_PROMPT_SEAT1_MERLIN') &&
        !extractSystemText(reqS1A).includes('ROLE_PROMPT_SEAT2_ASSASSIN') &&
        extractSystemText(reqS2A).includes('ROLE_PROMPT_SEAT2_ASSASSIN') &&
        !extractSystemText(reqS2A).includes('ROLE_PROMPT_SEAT1_MERLIN'),
      modeA_gmBlind:
        !!reqGmA &&
        !extractAllText(reqGmA).includes('merlin') &&
        !extractAllText(reqGmA).includes('assassin') &&
        !extractAllText(reqGmA).includes('SECRET_THOUGHT'),
      modeA_perSessionModelRouting:
        !!reqGmA && !!reqS1A && !!reqS2A &&
        reqGmA.protocol === 'anthropic-messages' &&
        reqGmA.body.model === 'deepseek-v4-flash' &&
        reqGmA.headers['x-api-key'] === SECRET_DEEPSEEK &&
        reqS1A.protocol === 'openai-completions' &&
        reqS1A.body.model === 'alpha-model' &&
        reqS1A.headers['authorization'] === `Bearer ${SECRET_ALPHA}` &&
        reqS2A.protocol === 'openai-completions' &&
        reqS2A.body.model === 'beta-model' &&
        reqS2A.headers['authorization'] === `Bearer ${SECRET_BETA}`,
      modeA_crossRoleZeroLeak:
        !!reqS2A &&
        !extractAllText(reqS2A).includes('已知红方座位=[seat-2]') &&
        !extractAllText(reqS2A).includes('角色=merlin') &&
        !extractAllText(reqS2A).includes('SECRET_THOUGHT_MERLIN'),
      modeB_received3Requests: modeBRequests.length === 3,
      modeB_promptIsolation:
        modeBRequests.length === 3 &&
        extractSystemText(modeBRequests[0]!).includes('ROLE_PROMPT_GM') &&
        extractSystemText(modeBRequests[1]!).includes('ROLE_PROMPT_SEAT1_MERLIN') &&
        extractSystemText(modeBRequests[2]!).includes('ROLE_PROMPT_SEAT2_ASSASSIN'),
    }

    const report = {
      nodeVersion: process.version,
      execPath: process.execPath,
      tempRoot,
      assertions,
      secretHits,
      jsonlCount: allJsonlFiles.length,
      modeARequestCount: modeARequests.length,
      modeBRequestCount: modeBRequests.length,
      modeA: {
        architecture: 'single-dsh-subprocess + custom-cordis-plugin',
        bootMs: Number(modeABootMs.toFixed(1)),
        turnLatencyMs: {
          gm: Number(gmMsA.toFixed(1)),
          seat1: Number(s1MsA.toFixed(1)),
          seat2: Number(s2MsA.toFixed(1)),
        },
        childRssMb: modeARssKb ? Number((modeARssKb / 1024).toFixed(1)) : null,
        finishReasons: {
          gm: gmResA.finishReason,
          seat1: s1ResA.finishReason,
          seat2: s2ResA.finishReason,
        },
        tokenUsage: {
          gm: extractTokenUsage(gmResA.events),
          seat1: extractTokenUsage(s1ResA.events),
          seat2: extractTokenUsage(s2ResA.events),
        },
        finalResponses: {
          gm: gmResA.finalResponse,
          seat1: s1ResA.finalResponse,
          seat2: s2ResA.finalResponse,
        },
      },
      modeB: {
        architecture: 'multi-dsh-subprocesses (3 processes)',
        parallelBootMs: Number(modeBParallelBootMs.toFixed(1)),
        turnLatencyMs: {
          gm: Number(modeBTurnMs[0]!.toFixed(1)),
          seat1: Number(modeBTurnMs[1]!.toFixed(1)),
          seat2: Number(modeBTurnMs[2]!.toFixed(1)),
        },
        totalChildRssMb: Number((modeBRssKbs.reduce((acc, v) => acc + (v ?? 0), 0) / 1024).toFixed(1)),
        perChildRssMb: modeBRssKbs.map((v) => (v ? Number((v / 1024).toFixed(1)) : null)),
        finishReasons: modeBResults.map((r) => r.finishReason),
        finalResponses: modeBResults.map((r) => r.finalResponse),
      },
    }

    console.log(JSON.stringify(report, null, 2))
    const allPassed = Object.values(assertions).every(Boolean)
    if (!allPassed) {
      process.exitCode = 1
    }
  } finally {
    await mock.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

await main()
