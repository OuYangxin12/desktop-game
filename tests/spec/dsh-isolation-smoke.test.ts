/**
 * tt.spec-dsh-smoke (M0)
 * Verifies r.dsh-isolation, inv.no-host-dsh, inv.gm-blind, inv.zero-leak, inv.no-secret-log:
 * - Boots isolated dshHome with stripped sdk-minimal (no bash/pwsh/fs tools)
 * - Uses explicit minimal env allowlist with HOME pointed to an isolated temp directory (never passes ...process.env)
 * - Never touches or traverses host ~/.dsh; system-level zero-read is audited externally via strace
 * - Drives 1 blind GM + 2 AI (Merlin & Assassin) with distinct system prompts, visibilities, and model routes
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { DeepSeekHarness } from '../../deepseek-harness/packages/sdk/client/src/index.ts'
import { startDualMockLlmServer, type CapturedLlmRequest } from '../../spikes/dsh-spike/mock-llm.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const PATCH_PATH = resolve(REPO_ROOT, 'spikes/dsh-spike/avalon-patch.cordis.yml')
const MODE_A_PATCH_PATH = resolve(REPO_ROOT, 'spikes/dsh-spike/avalon-mode-a.cordis.yml')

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

describe('tt.spec-dsh-smoke: isolated DSH multi-session & custom model routing', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('runs 1 blind GM + 2 AI in isolated dshHome with minimal env allowlist and zero leaks', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'tt-spec-dsh-smoke-'))
    cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }))
    const isolatedHome = join(tempRoot, 'isolated-home')
    mkdirSync(isolatedHome, { recursive: true })

    const secretDeepSeek = 'SMOKE_SECRET_DEEPSEEK_TOKEN'
    const secretAlpha = 'SMOKE_SECRET_ALPHA_TOKEN'
    const secretBeta = 'SMOKE_SECRET_BETA_TOKEN'

    const mock = await startDualMockLlmServer((req) => {
      const sys = extractSystemText(req)
      if (sys.includes('SMOKE_GM_PERSONA')) {
        return { text: '【GM】第1轮开场：请1号队长提议2人队伍。', inputTokens: 100, outputTokens: 25 }
      }
      if (sys.includes('SMOKE_MERLIN_PERSONA')) {
        return {
          text: JSON.stringify({
            privateThought: 'MERLIN_SECRET_THOUGHT: 已知2号是红方。',
            publicSpeech: '我提议1号和3号出征。',
            action: { type: 'propose_team', team: ['seat-1', 'seat-3'] },
          }),
          inputTokens: 150,
          outputTokens: 45,
        }
      }
      if (sys.includes('SMOKE_ASSASSIN_PERSONA')) {
        return {
          text: JSON.stringify({
            privateThought: 'ASSASSIN_SECRET_THOUGHT: 暂且附和观察1号。',
            publicSpeech: '1号和3号先试一轮可以接受。',
            action: { type: 'speak_only' },
          }),
          inputTokens: 145,
          outputTokens: 40,
        }
      }
      return { text: '{"error":"unexpected_session"}', inputTokens: 10, outputTokens: 5 }
    })
    cleanups.push(() => mock.close())

    const dshHome = join(tempRoot, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    const configPath = join(tempRoot, 'sessions.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        'smoke-gm': {
          systemPrompt: 'SMOKE_GM_PERSONA: 盲态主持人，终局前不接触任何角色底牌。',
          suppressRuntimeContext: true,
          provider: 'deepseek-official',
          model: 'deepseek-v4-flash',
        },
        'smoke-seat1': {
          systemPrompt: 'SMOKE_MERLIN_PERSONA: 1号位梅林（蓝方）。',
          suppressRuntimeContext: true,
          provider: 'openai-compat-alpha',
          model: 'alpha-model',
        },
        'smoke-seat2': {
          systemPrompt: 'SMOKE_ASSASSIN_PERSONA: 2号位刺客（红方）。',
          suppressRuntimeContext: true,
          provider: 'openai-compat-beta',
          model: 'beta-model',
        },
      }),
    )

    const harness = new DeepSeekHarness({
      profile: 'sdk-minimal',
      dshHome,
      cwd: REPO_ROOT,
      patches: [PATCH_PATH, MODE_A_PATCH_PATH],
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      initializeTimeoutMs: 30_000,
      env: {
        PATH: '/home/oyx/.nvm/versions/node/v24.22.3/bin:/usr/local/bin:/usr/bin:/bin',
        HOME: isolatedHome,
        TMPDIR: tempRoot,
        AVALON_SESSION_CONFIG_PATH: configPath,
        SPIKE_DEEPSEEK_API_KEY: secretDeepSeek,
        SPIKE_DEEPSEEK_BASE_URL: mock.messagesUrl,
        SPIKE_ALPHA_API_KEY: secretAlpha,
        SPIKE_ALPHA_BASE_URL: mock.openaiV1Url,
        SPIKE_BETA_API_KEY: secretBeta,
        SPIKE_BETA_BASE_URL: mock.openaiV1Url,
      },
    })
    cleanups.push(() => harness.close())

    const bootT0 = performance.now()
    await harness.start()
    const bootMs = performance.now() - bootT0

    const gmRes = await harness.run('【公开状态】第1轮 SETUP->TEAM_PROPOSAL，队长 seat-1，出征 2 人。', {
      sessionId: 'smoke-gm',
    })
    const s1Res = await harness.run('【私密视野】role=merlin, redSeats=[seat-2]。请提议2人队伍。', {
      sessionId: 'smoke-seat1',
    })
    const s2Res = await harness.run('【私密视野】role=assassin, redTeammates=[]。【公开发言】seat-1 提议 [seat-1, seat-3]。', {
      sessionId: 'smoke-seat2',
    })

    assert.equal(gmRes.finishReason, 'completed')
    assert.equal(s1Res.finishReason, 'completed')
    assert.equal(s2Res.finishReason, 'completed')
    assert.equal(mock.requests.length, 3)

    const [reqGm, reqS1, reqS2] = mock.requests
    assert.ok(reqGm && reqS1 && reqS2)

    // 1. No coding/filesystem/shell tools exposed
    for (const req of mock.requests) {
      assert.ok(!Array.isArray(req.body.tools) || req.body.tools.length === 0)
    }

    // 2. Per-session system prompt isolation
    assert.match(extractSystemText(reqGm), /SMOKE_GM_PERSONA/)
    assert.doesNotMatch(extractSystemText(reqGm), /SMOKE_MERLIN_PERSONA|SMOKE_ASSASSIN_PERSONA/)
    assert.match(extractSystemText(reqS1), /SMOKE_MERLIN_PERSONA/)
    assert.doesNotMatch(extractSystemText(reqS1), /SMOKE_ASSASSIN_PERSONA/)
    assert.match(extractSystemText(reqS2), /SMOKE_ASSASSIN_PERSONA/)
    assert.doesNotMatch(extractSystemText(reqS2), /SMOKE_MERLIN_PERSONA/)

    // 3. GM blind & cross-role zero leak
    assert.doesNotMatch(JSON.stringify(reqGm.body), /merlin|assassin|MERLIN_SECRET_THOUGHT/)
    assert.doesNotMatch(JSON.stringify(reqS2.body), /role=merlin|redSeats=\[seat-2\]|MERLIN_SECRET_THOUGHT/)

    // 4. Per-session model routing across llm-deepseek-api-key and llm-pi-ai
    assert.equal(reqGm.protocol, 'anthropic-messages')
    assert.equal(reqGm.body.model, 'deepseek-v4-flash')
    assert.equal(reqGm.headers['x-api-key'], secretDeepSeek)

    assert.equal(reqS1.protocol, 'openai-completions')
    assert.equal(reqS1.body.model, 'alpha-model')
    assert.equal(reqS1.headers['authorization'], `Bearer ${secretAlpha}`)

    assert.equal(reqS2.protocol, 'openai-completions')
    assert.equal(reqS2.body.model, 'beta-model')
    assert.equal(reqS2.headers['authorization'], `Bearer ${secretBeta}`)

    await harness.close()

    // 5. Secrets never written into session JSONL logs
    const jsonlFiles = collectJsonlFiles(dshHome)
    assert.equal(jsonlFiles.length, 3)
    for (const file of jsonlFiles) {
      const raw = readFileSync(file, 'utf8')
      for (const secret of [secretDeepSeek, secretAlpha, secretBeta]) {
        assert.equal(raw.includes(secret), false, `secret leaked in ${file}`)
      }
    }

    // 6. Isolated HOME/.dsh was never created (DSH honored DSH_HOME exclusively)
    assert.equal(existsSync(join(isolatedHome, '.dsh')), false)
    assert.ok(bootMs > 0)
  })
})
