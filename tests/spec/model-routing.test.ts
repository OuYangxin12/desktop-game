/**
 * tt.spec-model-routing (M1)
 * Verifies r.model-config, inv.no-secret-log, c.model-config and i.model-profile:
 * - at least two user-defined model profiles run in one match, including per-role
 *   routing across both wire protocols (Messages and OpenAI-compatible),
 * - a missing or illegal configuration blocks the match before it starts,
 * - the DSH child receives an explicit minimal environment allowlist only,
 * - every audit line, DSH JSONL file, generated patch, session config, error
 *   object and diagnostics snapshot is scanned for credential plaintext (0 hits),
 * - AgentTurnEnvelope validation, bounded retry and turn timeout behave as the
 *   engine's E3/E5 handling expects.
 */

// design: avalon#r.model-config
// design: avalon#inv.no-secret-log

import assert from 'node:assert/strict'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  AgentRuntimeError,
  AgentTurnError,
  DshAgentRuntime,
  PROTECTED_STORE_FILE_MODE,
  createAgentTurnDriver,
  normalizeProviderBaseUrl,
  parseAgentTurnEnvelope,
  truncatePublicSpeech,
  validateModelRouting,
  writeProtectedStore,
  type AgentRoleBinding,
  type ModelRoutingConfig,
} from '../../packages/agent-runtime/src/index.ts'
import {
  extractApiKeyHeader,
  extractSystemText,
  startMockLlmGateway,
  type MockGatewayReply,
} from '../../packages/agent-runtime/src/testing/mock-llm-gateway.ts'
import { apply as applySessionPlugin } from '../../packages/agent-runtime/src/session-plugin.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

const SECRET_DEEPSEEK = 'TT_ROUTING_SECRET_DEEPSEEK_7f3a91c2'
const SECRET_ALPHA = 'TT_ROUTING_SECRET_ALPHA_2c84bed0'
const SECRET_BETA = 'TT_ROUTING_SECRET_BETA_9d05af31'
const SECRET_ECHO = 'TT_ROUTING_SECRET_ECHO_55b1c8e4'
const ALL_SECRETS = [SECRET_DEEPSEEK, SECRET_ALPHA, SECRET_BETA, SECRET_ECHO]

const ENV_REF_DEEPSEEK = 'TT_ROUTING_ENV_DEEPSEEK_KEY'
const STORE_REF_ALPHA = 'TT_ROUTING_STORE_ALPHA_KEY'
const STORE_REF_BETA = 'TT_ROUTING_STORE_BETA_KEY'
const STORE_REF_ECHO = 'TT_ROUTING_STORE_ECHO_KEY'

const PERSONAS = {
  gm: 'TT_PERSONA_GM: 你是盲态主持人，只播报公开局势。',
  merlin: 'TT_PERSONA_MERLIN: 你是1号位梅林，仅据私密视野行动。',
  assassin: 'TT_PERSONA_ASSASSIN: 你是2号位刺客，隐藏身份并带偏蓝方。',
  flaky: 'TT_PERSONA_FLAKY: 第一次输出格式错误，随后纠正。',
  broken: 'TT_PERSONA_BROKEN: 始终输出缺少 action 的 JSON。',
  slow: 'TT_PERSONA_SLOW: 该模型响应很慢。',
  echo: 'TT_PERSONA_ECHO: 伪造网关报错并回显密钥。',
} as const

const VALID_ENVELOPE = {
  privateThought: 'TT_THOUGHT_MERLIN: seat-2 是红方，先不暴露。',
  publicSpeech: '建议 seat-1 与 seat-3 先出征。',
  action: { type: 'propose_team', team: ['seat-1', 'seat-3'] },
}

function writeStore(path: string, secrets: Record<string, string>, mode = PROTECTED_STORE_FILE_MODE): void {
  writeProtectedStore(path, new Map(Object.entries(secrets)))
  chmodSync(path, mode)
}

function collectFiles(dir: string): string[] {
  const files: string[] = []
  if (!existsSync(dir)) return files
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.push(full)
    }
  }
  walk(dir)
  return files
}


function roleBindings(): AgentRoleBinding[] {
  return [
    { role: 'gm', systemPrompt: PERSONAS.gm },
    { role: 'seat-1', systemPrompt: PERSONAS.merlin },
    { role: 'seat-2', systemPrompt: PERSONAS.assassin },
    { role: 'seat-3', systemPrompt: PERSONAS.flaky },
    { role: 'seat-4', systemPrompt: PERSONAS.broken },
    { role: 'seat-5', systemPrompt: PERSONAS.slow },
  ]
}

/** Responder covering every persona used by the spec. */
function makeResponder(state: { flakyCalls: number }) {
  return (request: { protocol: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }): MockGatewayReply => {
    const system = extractSystemText(request as never)
    if (system.includes('TT_PERSONA_GM')) {
      return {
        text: JSON.stringify({
          privateThought: 'TT_THOUGHT_GM: 开场只播报公开状态。',
          publicSpeech: '第1轮开始，请1号队长提议2人出征。',
          action: { type: 'speak_only' },
        }),
        inputTokens: 100,
        outputTokens: 25,
      }
    }
    if (system.includes('TT_PERSONA_MERLIN')) {
      return { text: JSON.stringify(VALID_ENVELOPE), inputTokens: 150, outputTokens: 45 }
    }
    if (system.includes('TT_PERSONA_ASSASSIN')) {
      return {
        text: JSON.stringify({
          privateThought: 'TT_THOUGHT_ASSASSIN: 先附和1号再看机会。',
          publicSpeech: '1号与3号先试一轮可以接受。',
          action: { type: 'vote', vote: 'approve' },
        }),
        inputTokens: 145,
        outputTokens: 38,
      }
    }
    if (system.includes('TT_PERSONA_FLAKY')) {
      state.flakyCalls += 1
      if (state.flakyCalls === 1) return { text: '这一行不是 JSON', inputTokens: 60, outputTokens: 8 }
      return {
        text: JSON.stringify({
          privateThought: 'TT_THOUGHT_FLAKY: 第二次改为合法输出。',
          publicSpeech: '我同意这一队。',
          action: { type: 'vote', vote: 'approve' },
        }),
        inputTokens: 90,
        outputTokens: 20,
      }
    }
    if (system.includes('TT_PERSONA_BROKEN')) {
      return { text: '{"privateThought":"TT_THOUGHT_BROKEN: 我忘了动作字段"}', inputTokens: 70, outputTokens: 12 }
    }
    if (system.includes('TT_PERSONA_SLOW')) {
      return {
        text: JSON.stringify({
          privateThought: 'TT_THOUGHT_SLOW: 慢速回答。',
          action: { type: 'mission', card: 'success' },
        }),
        delayMs: 1_200,
        inputTokens: 80,
        outputTokens: 15,
      }
    }
    if (system.includes('TT_PERSONA_ECHO')) {
      const key = extractApiKeyHeader(request as never) ?? 'unknown'
      return {
        status: 500,
        body: { error: { type: 'authentication_error', message: `upstream rejected key ${key}` } },
      }
    }
    return { text: '{"error":"unexpected_persona"}', inputTokens: 10, outputTokens: 2 }
  }
}

function baseRouting(mock: { messagesUrl: string; openaiV1Url: string }): ModelRoutingConfig {
  return {
    profiles: [
      {
        id: 'ds-official',
        kind: 'deepseek-official',
        displayName: 'DeepSeek Messages',
        baseUrl: mock.messagesUrl,
        model: 'deepseek-v4-flash',
        apiKeyRef: ENV_REF_DEEPSEEK,
        maxTokens: 512,
        contextWindow: 65536,
      },
      {
        id: 'alpha',
        kind: 'openai-compatible',
        displayName: 'Alpha Gateway',
        baseUrl: mock.openaiV1Url,
        model: 'alpha-model',
        apiKeyRef: STORE_REF_ALPHA,
        maxTokens: 768,
        contextWindow: 65536,
      },
      {
        id: 'beta',
        kind: 'openai-compatible',
        displayName: 'Beta Gateway',
        baseUrl: mock.openaiV1Url,
        model: 'beta-model',
        apiKeyRef: STORE_REF_BETA,
        contextWindow: 65536,
      },
    ],
    defaultProfileId: 'ds-official',
    roleOverrides: { 'seat-1': 'alpha', 'seat-2': 'beta' },
  }
}

describe('tt.spec-model-routing: custom model profiles, per-role routing and credential isolation', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn()
  })

  it('runs three profiles across both protocols, isolates sessions and leaks no credential', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'tt-spec-model-routing-'))
    cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }))

    process.env[ENV_REF_DEEPSEEK] = SECRET_DEEPSEEK
    process.env.TT_HOST_ONLY_SENTINEL_KEY = 'TT_HOST_ONLY_SENTINEL_VALUE_42'
    cleanups.push(() => {
      delete process.env[ENV_REF_DEEPSEEK]
      delete process.env.TT_HOST_ONLY_SENTINEL_KEY
    })
    assert.ok(process.versions.node !== undefined)

    const storePath = join(tempRoot, 'credentials', 'credentials.json')
    writeStore(storePath, {
      [STORE_REF_ALPHA]: SECRET_ALPHA,
      [STORE_REF_BETA]: SECRET_BETA,
    })
    assert.equal(statSync(storePath).mode & 0o077, 0, 'protected store must not be group/world readable')

    const flakyState = { flakyCalls: 0 }
    const mock = await startMockLlmGateway(makeResponder(flakyState))
    cleanups.push(() => mock.close())

    const dshHome = join(tempRoot, 'dsh-home')
    const stateDir = join(tempRoot, 'state')
    const runtime = new DshAgentRuntime({
      matchId: 'm1-routing',
      dshHome,
      stateDir,
      cwd: REPO_ROOT,
      routing: baseRouting(mock),
      roles: roleBindings(),
      credentials: { storePath, envAllowlist: [ENV_REF_DEEPSEEK] },
      defaultTurnTimeoutMs: 5_000,
      defaultMaxAttempts: 3,
      retryDelayMs: 50,
    })
    cleanups.push(() => runtime.close())

    const report = await runtime.preflight()
    assert.deepEqual(report.credentialRefs.sort(), [ENV_REF_DEEPSEEK, STORE_REF_ALPHA, STORE_REF_BETA].sort())
    assert.equal(report.profiles.length, 3)
    assert.equal(report.roleRoutes.find((route) => route.role === 'gm')?.profileId, 'ds-official')
    assert.equal(report.roleRoutes.find((route) => route.role === 'seat-1')?.profileId, 'alpha')
    assert.equal(report.roleRoutes.find((route) => route.role === 'seat-2')?.profileId, 'beta')
    assert.equal(report.roleRoutes.find((route) => route.role === 'seat-3')?.profileId, 'ds-official')

    await runtime.start()

    const gmTurn = await runtime.runTurn('gm', '【公开状态】第1轮，队长 seat-1，出征 2 人，请播报。')
    const merlinTurn = await runtime.runTurn('seat-1', '【私密视野】角色=merlin，红方=[seat-2]。请提议队伍。', {
      expectedActionTypes: ['propose_team'],
    })
    const assassinTurn = await runtime.runTurn('seat-2', '【私密视野】角色=assassin，队友=[]。请对当前队伍投票。', {
      expectedActionTypes: ['vote'],
    })

    assert.equal(gmTurn.envelope?.action.type, 'speak_only')
    assert.equal(merlinTurn.envelope?.action.type, 'propose_team')
    assert.deepEqual((merlinTurn.envelope?.action as { team: string[] }).team, ['seat-1', 'seat-3'])
    assert.equal(assassinTurn.envelope?.action.type, 'vote')
    assert.equal(merlinTurn.validationError, undefined)
    assert.match(merlinTurn.rawText, /propose_team/)
    assert.equal(merlinTurn.metrics.attempts, 1)
    assert.equal(merlinTurn.metrics.inputTokens, 150)
    assert.equal(merlinTurn.metrics.outputTokens, 45)
    assert.equal(merlinTurn.metrics.totalTokens, 195)
    assert.ok(merlinTurn.metrics.latencyMs > 0)

    assert.equal(mock.requests.length, 3, 'each role turn must reach the gateway exactly once')

    const gmRequest = mock.requests.find((request) => request.body.model === 'deepseek-v4-flash')
    const alphaRequest = mock.requests.find((request) => request.body.model === 'alpha-model')
    const betaRequest = mock.requests.find((request) => request.body.model === 'beta-model')
    assert.ok(gmRequest && alphaRequest && betaRequest, 'all three profiles must be observed on the wire')

    assert.equal(gmRequest.protocol, 'anthropic-messages')
    assert.equal(extractApiKeyHeader(gmRequest), SECRET_DEEPSEEK)
    assert.equal(gmRequest.body.max_tokens, 512, 'per-profile maxTokens must become the request cap')
    assert.equal(alphaRequest.protocol, 'openai-completions')
    assert.equal(extractApiKeyHeader(alphaRequest), SECRET_ALPHA)
    assert.equal(betaRequest.protocol, 'openai-completions')
    assert.equal(extractApiKeyHeader(betaRequest), SECRET_BETA)

    for (const request of mock.requests) {
      const tools = request.body.tools
      assert.ok(tools === undefined || (Array.isArray(tools) && tools.length === 0), 'no tool may be exposed to game agents')
    }

    assert.match(extractSystemText(gmRequest), /TT_PERSONA_GM/)
    assert.doesNotMatch(extractSystemText(gmRequest), /TT_PERSONA_MERLIN|TT_PERSONA_ASSASSIN/)
    assert.match(extractSystemText(alphaRequest), /TT_PERSONA_MERLIN/)
    assert.doesNotMatch(extractSystemText(alphaRequest), /TT_PERSONA_GM|TT_PERSONA_ASSASSIN/)
    assert.match(extractSystemText(betaRequest), /TT_PERSONA_ASSASSIN/)
    assert.doesNotMatch(extractSystemText(betaRequest), /TT_PERSONA_GM|TT_PERSONA_MERLIN/)

    const childEnv = runtime.inspectChildEnvironment()
    assert.ok(childEnv.pid !== null, 'child pid must be observable')
    assert.ok(childEnv.raw !== null, '/proc/<pid>/environ must be readable for the isolation audit')
    assert.equal(childEnv.keys.includes('TT_HOST_ONLY_SENTINEL_KEY'), false, 'host env must not be inherited')
    assert.equal(childEnv.raw.includes('TT_HOST_ONLY_SENTINEL_VALUE_42'), false, 'host env values must not be inherited')
    assert.equal(childEnv.keys.includes('DEEPSEEK_API_KEY'), false, 'unrelated host credentials must not be forwarded')
    assert.deepEqual(childEnv.unexpectedKeys, [], 'child env must contain only the allowlist')
    assert.deepEqual(childEnv.violations, [], 'child env must point at the isolated home and harness tsconfig')

    const expectedKeys = runtime.expectedChildEnvironmentKeys()
    for (const key of expectedKeys) assert.ok(childEnv.keys.includes(key), `child env is missing ${key}`)
    for (const ref of [ENV_REF_DEEPSEEK, STORE_REF_ALPHA, STORE_REF_BETA]) {
      assert.ok(childEnv.keys.includes(ref), `child env must carry credential ref ${ref}`)
    }
    const envPairs = new Map(
      childEnv.raw.split('\0').filter((entry) => entry.length > 0).map((entry) => {
        const index = entry.indexOf('=')
        return [entry.slice(0, index), entry.slice(index + 1)] as const
      }),
    )
    assert.equal(envPairs.get('DSH_HOME'), resolve(dshHome), 'DSH_HOME must be the project-isolated harness home')
    assert.ok(
      (envPairs.get('HOME') ?? '').endsWith('isolated-home'),
      `isolated HOME expected, got ${envPairs.get('HOME')}`,
    )
    assert.match(envPairs.get('TSX_TSCONFIG_PATH') ?? '', /deepseek-harness/)

    assert.equal(runtime.getMetrics().find((entry) => entry.role === 'seat-1')?.turns, 1)
    assert.equal(runtime.getMetrics().find((entry) => entry.role === 'seat-1')?.inputTokens, 150)

    await runtime.close()

    // Credential scan over every artifact this match produced.
    const scanTargets = [
      ...collectFiles(join(dshHome, 'sessions')),
      runtime.auditLogPath,
      runtime.patchPath,
      runtime.sessionConfigPath,
    ]
    assert.ok(scanTargets.length >= 3, 'the match must have produced DSH JSONL, audit and generated config files')
    const scanned: Array<{ path: string; text: string }> = scanTargets.map((path) => ({ path, text: readFileSync(path, 'utf8') }))
    scanned.push({ path: '<describe()>', text: JSON.stringify(runtime.describe()) })
    scanned.push({ path: '<preflight>', text: JSON.stringify(report) })
    for (const target of scanned) {
      for (const secret of ALL_SECRETS) {
        assert.equal(target.text.includes(secret), false, `credential leaked in ${target.path}`)
      }
    }

    const storeText = readFileSync(storePath, 'utf8')
    assert.ok(storeText.includes(SECRET_ALPHA), 'sanity: the protected store really holds the stored key')
  })

  it('blocks missing or illegal configuration before any child starts', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'tt-spec-model-routing-config-'))
    cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }))

    const mock = await startMockLlmGateway(() => ({ text: '{}' }))
    cleanups.push(() => mock.close())

    const routing = baseRouting(mock)

    const assertCode = (fn: () => unknown, code: string) => {
      assert.throws(fn, (error: unknown) => {
        assert.ok(error instanceof AgentRuntimeError)
        assert.equal(error.code, code)
        return true
      })
    }

    assertCode(
      () => validateModelRouting({ ...routing, defaultProfileId: 'missing-profile' }, roleBindings()),
      'ERR_MODEL_CONFIG_UNKNOWN_DEFAULT',
    )
    assertCode(
      () => validateModelRouting({ ...routing, profiles: [] }, roleBindings()),
      'ERR_MODEL_CONFIG_EMPTY',
    )
    assertCode(
      () => validateModelRouting({
        ...routing,
        profiles: [...routing.profiles, { ...routing.profiles[0]!, id: 'ds-second' }],
      }, roleBindings()),
      'ERR_MODEL_CONFIG_PROVIDER_ROUTE_CONFLICT',
    )
    assertCode(
      () => validateModelRouting({ ...routing, roleOverrides: { 'seat-9': 'alpha' } as never }, roleBindings()),
      'ERR_MODEL_CONFIG_UNKNOWN_ROLE',
    )
    assertCode(
      () => validateModelRouting({ ...routing, roleOverrides: { 'seat-1': 'nope' } }, roleBindings()),
      'ERR_MODEL_CONFIG_UNKNOWN_PROFILE',
    )
    assertCode(
      () => validateModelRouting({
        ...routing,
        profiles: [{ ...routing.profiles[1]!, baseUrl: 'https://user:pass@example.com/v1' }],
      }, roleBindings()),
      'ERR_MODEL_CONFIG_INVALID_FIELD',
    )

    // Missing credential: the error names the reference, never a value.
    const runtimeMissing = new DshAgentRuntime({
      matchId: 'm1-config-missing',
      dshHome: join(tempRoot, 'dsh-home-missing'),
      stateDir: join(tempRoot, 'state-missing'),
      cwd: REPO_ROOT,
      routing,
      roles: roleBindings(),
      credentials: { envAllowlist: [] },
    })
    await assert.rejects(
      () => runtimeMissing.preflight(),
      (error: unknown) => {
        assert.ok(error instanceof AgentRuntimeError)
        assert.equal(error.code, 'ERR_MODEL_CREDENTIAL_MISSING')
        const serialized = JSON.stringify(error.toJSON())
        assert.ok(serialized.includes(STORE_REF_ALPHA), 'the missing reference must be named')
        for (const secret of ALL_SECRETS) assert.equal(serialized.includes(secret), false)
        return true
      },
    )

    // Insecure store permissions are refused, again without echoing the value.
    const insecureStore = join(tempRoot, 'insecure-credentials.json')
    writeStore(insecureStore, { [STORE_REF_ALPHA]: SECRET_ALPHA }, 0o644)
    const runtimeInsecure = new DshAgentRuntime({
      matchId: 'm1-config-insecure',
      dshHome: join(tempRoot, 'dsh-home-insecure'),
      stateDir: join(tempRoot, 'state-insecure'),
      cwd: REPO_ROOT,
      routing,
      roles: roleBindings(),
      credentials: { storePath: insecureStore, envAllowlist: [ENV_REF_DEEPSEEK] },
    })
    await assert.rejects(
      () => runtimeInsecure.preflight(),
      (error: unknown) => {
        assert.ok(error instanceof AgentRuntimeError)
        assert.equal(error.code, 'ERR_CREDENTIAL_STORE_INSECURE')
        assert.equal(JSON.stringify(error.toJSON()).includes(SECRET_ALPHA), false)
        return true
      },
    )

    // Unreachable endpoint is caught by the opt-in connectivity probe.
    process.env[ENV_REF_DEEPSEEK] = SECRET_DEEPSEEK
    cleanups.push(() => { delete process.env[ENV_REF_DEEPSEEK] })
    const runtimeUnreachable = new DshAgentRuntime({
      matchId: 'm1-config-unreachable',
      dshHome: join(tempRoot, 'dsh-home-unreachable'),
      stateDir: join(tempRoot, 'state-unreachable'),
      cwd: REPO_ROOT,
      routing: {
        profiles: [{ ...routing.profiles[0]!, baseUrl: 'http://127.0.0.1:1' }],
        defaultProfileId: 'ds-official',
      },
      roles: [{ role: 'gm', systemPrompt: PERSONAS.gm }],
      credentials: { envAllowlist: [ENV_REF_DEEPSEEK] },
    })
    await assert.rejects(
      () => runtimeUnreachable.preflight({ connectivity: true }),
      (error: unknown) => {
        assert.ok(error instanceof AgentRuntimeError)
        assert.equal(error.code, 'ERR_MODEL_PROFILE_UNREACHABLE')
        return true
      },
    )

    // The host harness home is refused outright.
    const hostHome = join(homedir(), '.dsh')
    const runtimeHostHome = new DshAgentRuntime({
      matchId: 'm1-config-host-home',
      dshHome: hostHome,
      stateDir: join(tempRoot, 'state-host-home'),
      cwd: REPO_ROOT,
      routing,
      roles: [{ role: 'gm', systemPrompt: PERSONAS.gm }],
      credentials: { envAllowlist: [ENV_REF_DEEPSEEK] },
    })
    await assert.rejects(
      () => runtimeHostHome.preflight(),
      (error: unknown) => {
        assert.ok(error instanceof AgentRuntimeError)
        assert.equal(error.code, 'ERR_RUNTIME_DSH_HOME_FORBIDDEN')
        return true
      },
    )
  })

  it('retries malformed envelopes, bounds timeouts and redacts upstream errors', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'tt-spec-model-routing-retry-'))
    cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }))

    const flakyState = { flakyCalls: 0 }
    const mock = await startMockLlmGateway(makeResponder(flakyState))
    cleanups.push(() => mock.close())

    const storePath = join(tempRoot, 'credentials.json')
    writeStore(storePath, {
      [STORE_REF_ALPHA]: SECRET_ALPHA,
      [STORE_REF_ECHO]: SECRET_ECHO,
    })

    const routing: ModelRoutingConfig = {
      profiles: [
        {
          id: 'local',
          kind: 'openai-compatible',
          baseUrl: mock.openaiV1Url,
          model: 'local-model',
          apiKeyRef: STORE_REF_ALPHA,
        },
        {
          id: 'echo',
          kind: 'openai-compatible',
          baseUrl: mock.openaiV1Url,
          model: 'echo-model',
          apiKeyRef: STORE_REF_ECHO,
        },
      ],
      defaultProfileId: 'local',
      roleOverrides: { 'seat-2': 'echo' },
    }

    const runtime = new DshAgentRuntime({
      matchId: 'm1-retry',
      dshHome: join(tempRoot, 'dsh-home'),
      stateDir: join(tempRoot, 'state'),
      cwd: REPO_ROOT,
      routing,
      roles: [
        { role: 'seat-2', systemPrompt: PERSONAS.echo },
        { role: 'seat-3', systemPrompt: PERSONAS.flaky },
        { role: 'seat-4', systemPrompt: PERSONAS.broken },
        { role: 'seat-5', systemPrompt: PERSONAS.slow },
      ],
      credentials: { storePath, envAllowlist: [] },
      defaultTurnTimeoutMs: 5_000,
      defaultMaxAttempts: 3,
      retryDelayMs: 25,
    })
    cleanups.push(() => runtime.close())
    await runtime.start()

    // E3: malformed JSON on the first attempt is retried and then accepted.
    const flakyTurn = await runtime.runTurn('seat-3', '请投票。', { expectedActionTypes: ['vote'] })
    assert.equal(flakyTurn.envelope?.action.type, 'vote')
    assert.equal(flakyTurn.metrics.attempts, 2)
    assert.equal(flakyTurn.warnings.length, 1)
    assert.match(flakyTurn.warnings[0]!, /ERR_AGENT_ENVELOPE_INVALID/)

    // E3: a persistently invalid envelope exhausts the bounded retry budget.
    await assert.rejects(
      () => runtime.runTurn('seat-4', '请输出行动。', { maxAttempts: 3, retryDelayMs: 10 }),
      (error: unknown) => {
        assert.ok(error instanceof AgentTurnError)
        assert.equal(error.code, 'ERR_AGENT_ENVELOPE_INVALID')
        assert.equal(error.attempts, 3)
        assert.equal(error.timedOut, false)
        for (const secret of ALL_SECRETS) assert.equal(JSON.stringify(error.toJSON()).includes(secret), false)
        return true
      },
    )

    // E5: a slow model is abandoned at the timeout instead of stalling the match.
    const slowStartedAt = performance.now()
    await assert.rejects(
      () => runtime.runTurn('seat-5', '请提交任务牌。', { timeoutMs: 200, maxAttempts: 1 }),
      (error: unknown) => {
        assert.ok(error instanceof AgentTurnError)
        assert.equal(error.code, 'ERR_AGENT_TIMEOUT')
        assert.equal(error.timedOut, true)
        return true
      },
    )
    assert.ok(performance.now() - slowStartedAt < 1_000, 'timeout must fire near its bound, not after the model replies')

    // Upstream error echoing the API key must be redacted before the engine sees it.
    const echoSecretSeen: string[] = []
    await assert.rejects(
      () => runtime.runTurn('seat-2', '请发言。', { maxAttempts: 1 }),
      (error: unknown) => {
        assert.ok(error instanceof AgentTurnError)
        assert.equal(error.code, 'ERR_AGENT_REQUEST_FAILED')
        const serialized = JSON.stringify(error.toJSON())
        assert.equal(serialized.includes(SECRET_ECHO), false, 'upstream key echo must be redacted')
        echoSecretSeen.push(serialized)
        return true
      },
    )
    const echoRequest = mock.requests.find((request) => request.body.model === 'echo-model')
    assert.equal(extractApiKeyHeader(echoRequest as never), SECRET_ECHO, 'sanity: the upstream error really carried the key')

    // The durable DSH session log must be clean immediately after the failed
    // turn, not only once the runtime closes.
    const liveSessionFiles = collectFiles(join(tempRoot, 'dsh-home', 'sessions'))
    assert.ok(liveSessionFiles.length >= 1)
    for (const file of liveSessionFiles) {
      assert.equal(readFileSync(file, 'utf8').includes(SECRET_ECHO), false, `secret left in ${file}`)
    }

    // Defense in depth: if any component ever writes a credential into a
    // durable session log, the runtime scrubs it and records the fact.
    const seatTwoLog = liveSessionFiles.find((file) => file.includes('/seat-2/') && file.endsWith('.jsonl'))
    assert.ok(seatTwoLog, 'the echo role must own a DSH JSONL session log')
    appendFileSync(seatTwoLog, `${JSON.stringify({ injected: SECRET_ECHO })}\n`)
    assert.equal(runtime.scrubCredentialLeaks('spec-injected-leak', 'seat-2'), 1)
    assert.equal(readFileSync(seatTwoLog, 'utf8').includes(SECRET_ECHO), false)

    const auditText = readFileSync(runtime.auditLogPath, 'utf8')
    assert.match(auditText, /"event":"credential_scrub"/)
    for (const secret of ALL_SECRETS) {
      assert.equal(auditText.includes(secret), false, 'audit trail must never hold credential plaintext')
    }
    assert.match(auditText, /"event":"turn_failed"/)
    assert.match(auditText, /"event":"turn_exhausted"/)

    const aggregate = runtime.getMetrics().find((entry) => entry.role === 'seat-4')
    assert.equal(aggregate?.failures, 3)
    assert.equal(aggregate?.validationErrors, 3)
    assert.equal(aggregate?.retries, 2, 'three attempts mean two retries')
    assert.equal(runtime.getMetrics().find((entry) => entry.role === 'seat-3')?.retries, 1)

    await runtime.close()

    const dshFiles = collectFiles(join(tempRoot, 'dsh-home', 'sessions'))
    assert.ok(dshFiles.length >= 1)
    for (const file of dshFiles) {
      const text = readFileSync(file, 'utf8')
      for (const secret of ALL_SECRETS) assert.equal(text.includes(secret), false, `secret leaked in ${file}`)
    }

    // Envelope unit coverage: fenced JSON, shape errors and truncation helper.
    const fenced = parseAgentTurnEnvelope('```json\n{"privateThought":"t","action":{"type":"speak_only"}}\n```', {})
    assert.equal(fenced.action.type, 'speak_only')
    assert.throws(
      () => parseAgentTurnEnvelope('{"privateThought":"t"}', {}),
      (error: unknown) => error instanceof AgentRuntimeError && error.code === 'ERR_AGENT_ENVELOPE_INVALID',
    )
    assert.throws(
      () => parseAgentTurnEnvelope('{"privateThought":"t","action":{"type":"vote","vote":"approve"}}', {
        expectedActionTypes: ['mission'],
      }),
      (error: unknown) => {
        assert.ok(error instanceof AgentRuntimeError)
        assert.match(String(error.details.reason), /not allowed/)
        return true
      },
    )
    const truncated = truncatePublicSpeech('代'.repeat(320))
    assert.equal(truncated.truncated, true)
    assert.equal(Array.from(truncated.text).length, 300)
  })

  it('switches the default profile and per-role override between matches', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'tt-spec-model-routing-switch-'))
    cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }))

    const mock = await startMockLlmGateway(makeResponder({ flakyCalls: 0 }))
    cleanups.push(() => mock.close())

    const storePath = join(tempRoot, 'credentials.json')
    writeStore(storePath, { [STORE_REF_ALPHA]: SECRET_ALPHA, [STORE_REF_BETA]: SECRET_BETA })

    const base = baseRouting(mock)
    const switched: ModelRoutingConfig = {
      ...base,
      defaultProfileId: 'beta',
      roleOverrides: { gm: 'alpha', 'seat-1': 'beta' },
    }

    const runtime = new DshAgentRuntime({
      matchId: 'm1-switch',
      dshHome: join(tempRoot, 'dsh-home'),
      stateDir: join(tempRoot, 'state'),
      cwd: REPO_ROOT,
      routing: switched,
      roles: [
        { role: 'gm', systemPrompt: PERSONAS.gm },
        { role: 'seat-1', systemPrompt: PERSONAS.merlin },
      ],
      credentials: { storePath, envAllowlist: [] },
      defaultTurnTimeoutMs: 5_000,
    })
    cleanups.push(() => runtime.close())
    await runtime.start()

    const turn = await runtime.runTurn('gm', '【公开状态】第1轮开始。')
    assert.equal(turn.metrics.profileId, 'alpha')
    assert.equal(turn.envelope?.action.type, 'speak_only')

    const request = mock.requests[0]
    assert.ok(request)
    assert.equal(request.protocol, 'openai-completions')
    assert.equal(request.body.model, 'alpha-model')
    assert.equal(extractApiKeyHeader(request), SECRET_ALPHA)
    assert.match(extractSystemText(request), /TT_PERSONA_GM/)
    assert.equal(runtime.describe().defaultProfileId, 'beta')
  })

  it('adapts to the engine AgentTurnDriver contract with engine-owned retries', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'tt-spec-model-routing-driver-'))
    cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }))

    const mock = await startMockLlmGateway(makeResponder({ flakyCalls: 0 }))
    cleanups.push(() => mock.close())

    const storePath = join(tempRoot, 'credentials.json')
    writeStore(storePath, { [STORE_REF_ALPHA]: SECRET_ALPHA })

    const runtime = new DshAgentRuntime({
      matchId: 'm1-driver',
      dshHome: join(tempRoot, 'dsh-home'),
      stateDir: join(tempRoot, 'state'),
      cwd: REPO_ROOT,
      routing: {
        profiles: [{
          id: 'local',
          kind: 'openai-compatible',
          baseUrl: mock.openaiV1Url,
          model: 'alpha-model',
          apiKeyRef: STORE_REF_ALPHA,
          maxTokens: 768,
        }],
        defaultProfileId: 'local',
      },
      roles: [
        { role: 'seat-1', systemPrompt: PERSONAS.merlin },
        { role: 'seat-4', systemPrompt: PERSONAS.broken },
        { role: 'seat-5', systemPrompt: PERSONAS.slow },
      ],
      credentials: { storePath, envAllowlist: [] },
      defaultTurnTimeoutMs: 10_000,
    })
    cleanups.push(() => runtime.close())
    await runtime.start()

    const driver = createAgentTurnDriver(runtime)
    const engineRequest = (actorId: string, stepSeq: number) => ({
      matchId: 'm1-driver',
      sessionId: `m1-driver:${actorId}`,
      actorId,
      phase: 'TEAM_PROPOSAL',
      stepSeq,
      attempt: 1,
      systemPrompt: 'TT_ENGINE_SYSTEM_PROMPT_MARKER: 记住这是引擎注入的当步指令与重试反馈。',
      userPrompt: '请提议 2 人出征队伍。',
      scopedFeed: { recipientId: actorId, phase: 'TEAM_PROPOSAL', frozenAtSeq: 3, events: [] },
      visibilitySlice: {},
      timeoutMs: 5_000,
    })

    const engineResult = await driver.runTurn(engineRequest('seat-1', 1) as never)
    assert.match(engineResult.rawText, /propose_team/)
    assert.equal(engineResult.envelope?.action.type, 'propose_team')
    assert.equal(engineResult.usage?.inputTokens, 150)
    assert.equal(engineResult.usage?.outputTokens, 45)
    assert.equal(engineResult.usage?.totalTokens, 195)
    assert.ok(engineResult.durationMs >= 0)
    assert.equal(engineResult.modelInfo?.model, 'alpha-model')
    assert.equal(engineResult.modelInfo?.provider, 'avalon-local')
    assert.equal(runtime.getMetrics().find((entry) => entry.role === 'seat-1')?.turns, 1)

    // The engine's per-turn system prompt (with retry feedback) reaches the model.
    const firstRequest = mock.requests.at(-1)
    assert.ok(firstRequest)
    assert.match(JSON.stringify(firstRequest.body), /TT_ENGINE_SYSTEM_PROMPT_MARKER/)

    // A schema-invalid reply is returned as rawText, not thrown: the engine owns E3.
    const beforeBroken = mock.requests.length
    const brokenResult = await driver.runTurn(engineRequest('seat-4', 2) as never)
    assert.equal(brokenResult.envelope, undefined)
    assert.match(brokenResult.rawText, /privateThought/)
    assert.equal(mock.requests.length - beforeBroken, 1, 'the driver must run one attempt so engine retries do not multiply')

    // The engine's watchdog abort cancels the slow turn instead of waiting it out.
    await assert.rejects(
      () => driver.runTurn(engineRequest('seat-5', 3) as never, AbortSignal.timeout(60)),
      (error: unknown) => {
        assert.ok(error instanceof AgentRuntimeError)
        assert.equal(error.code, 'ERR_AGENT_ABORTED')
        return true
      },
    )

    await runtime.close()

    const auditText = readFileSync(runtime.auditLogPath, 'utf8')
    assert.match(auditText, /"event":"turn_succeeded"/)
    for (const secret of ALL_SECRETS) assert.equal(auditText.includes(secret), false)
    for (const file of collectFiles(join(tempRoot, 'dsh-home', 'sessions'))) {
      const text = readFileSync(file, 'utf8')
      for (const secret of ALL_SECRETS) assert.equal(text.includes(secret), false, `secret leaked in ${file}`)
    }
  })

  it('auto-normalizes trailing /chat/completions and /messages from baseUrl and succeeds against mock gateway', async () => {
    assert.equal(
      normalizeProviderBaseUrl('openai-compatible', 'https://opencode.ai/inference/openai/v1/chat/completions'),
      'https://opencode.ai/inference/openai/v1',
    )
    assert.equal(
      normalizeProviderBaseUrl('openai-compatible', 'https://opencode.ai/inference/openai/v1/Chat/Completions/'),
      'https://opencode.ai/inference/openai/v1',
    )
    assert.equal(
      normalizeProviderBaseUrl('deepseek-official', 'https://api.deepseek.com/anthropic/v1/messages/'),
      'https://api.deepseek.com/anthropic/v1',
    )

    const tempRoot = mkdtempSync(join(tmpdir(), 'avalon-routing-norm-'))
    cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }))

    const mock = await startMockLlmGateway(makeResponder({ flakyCalls: 0 }))
    cleanups.push(() => mock.close())

    const storePath = join(tempRoot, 'credentials.json')
    writeStore(storePath, { [STORE_REF_ALPHA]: SECRET_ALPHA })

    const routing: ModelRoutingConfig = {
      profiles: [{
        id: 'pasted-endpoint',
        kind: 'openai-compatible',
        baseUrl: `${mock.openaiV1Url}/chat/completions/`,
        model: 'alpha-model',
        apiKeyRef: STORE_REF_ALPHA,
      }],
      defaultProfileId: 'pasted-endpoint',
    }
    const roles: AgentRoleBinding[] = [{ role: 'seat-1', systemPrompt: PERSONAS.merlin }]
    const normalized = validateModelRouting(routing, roles)
    assert.equal(normalized.profiles[0]?.profile.baseUrl, mock.openaiV1Url)

    const runtime = new DshAgentRuntime({
      matchId: 'm1-norm',
      dshHome: join(tempRoot, 'dsh-home'),
      stateDir: join(tempRoot, 'state'),
      cwd: REPO_ROOT,
      routing,
      roles,
      credentials: { storePath, envAllowlist: [] },
      defaultTurnTimeoutMs: 10_000,
    })
    cleanups.push(() => runtime.close())

    await runtime.preflight()
    await runtime.start()

    const turn = await runtime.runTurn('seat-1', '请提议 2 人出征队伍。')
    assert.equal(turn.envelope?.action.type, 'propose_team')
    assert.equal(mock.requests.length, 1)
    const firstReq = mock.requests[0]
    assert.ok(firstReq)
    assert.equal(firstReq.path, '/v1/chat/completions')
    await runtime.close()
  })

  it('propagates redacted real upstream error (HTTP 404/401) instead of generic finishReason error', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'avalon-routing-err-'))
    cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }))

    const mock = await startMockLlmGateway((request) => {
      const key = extractApiKeyHeader(request as never) ?? 'missing'
      if (request.path.includes('/v1/')) {
        return {
          status: 404,
          body: { error: { type: 'not_found_error', message: `route missing for token ${key}` } },
        }
      }
      return { status: 401, body: { error: { message: `unauthorized ${key}` } } }
    })
    cleanups.push(() => mock.close())

    const storePath = join(tempRoot, 'credentials.json')
    writeStore(storePath, { [STORE_REF_ALPHA]: SECRET_ALPHA })

    const runtime = new DshAgentRuntime({
      matchId: 'm1-upstream-err',
      dshHome: join(tempRoot, 'dsh-home'),
      stateDir: join(tempRoot, 'state'),
      cwd: REPO_ROOT,
      routing: {
        profiles: [{
          id: 'bad-url',
          kind: 'openai-compatible',
          baseUrl: mock.openaiV1Url,
          model: 'alpha-model',
          apiKeyRef: STORE_REF_ALPHA,
        }],
        defaultProfileId: 'bad-url',
      },
      roles: [{ role: 'seat-1', systemPrompt: PERSONAS.merlin }],
      credentials: { storePath, envAllowlist: [] },
      defaultMaxAttempts: 1,
      defaultTurnTimeoutMs: 10_000,
    })
    cleanups.push(() => runtime.close())
    await runtime.start()

    await assert.rejects(
      () => runtime.runTurn('seat-1', '请开始第一轮。'),
      (error: unknown) => {
        assert.ok(error instanceof AgentTurnError)
        assert.equal(error.code, 'ERR_AGENT_REQUEST_FAILED')
        assert.equal(error.timedOut, false)
        assert.match(error.message, /finishReason "error"/)
        assert.match(error.message, /404|PI_AI_ERROR/)
        for (const secret of ALL_SECRETS) assert.equal(error.message.includes(secret), false)
        return true
      },
    )
    await runtime.close()

    const auditText = readFileSync(runtime.auditLogPath, 'utf8')
    assert.match(auditText, /"code":"ERR_AGENT_REQUEST_FAILED"/)
    assert.match(auditText, /404|PI_AI_ERROR/)
    for (const secret of ALL_SECRETS) assert.equal(auditText.includes(secret), false)
    for (const file of collectFiles(join(tempRoot, 'dsh-home', 'sessions'))) {
      const text = readFileSync(file, 'utf8')
      for (const secret of ALL_SECRETS) assert.equal(text.includes(secret), false, `secret leaked in ${file}`)
    }
  })

  it('injects x-opencode-session for opencode.ai via llm-pi-ai/request-headers and forwards profile headers', async () => {
    let headerHook: ((request: { provider: string; model: string; baseURL: string; sessionId?: string }, headers: Headers, next: () => Headers) => Headers) | undefined
    applySessionPlugin({
      agents: { list: () => [] },
      systemPrompt: { getSectionOrder: () => 0 },
      on(eventName: string, handler: (...args: any[]) => any) {
        if (eventName === 'llm-pi-ai/request-headers') headerHook = handler
      },
    } as never)
    assert.ok(headerHook, 'session plugin must register llm-pi-ai/request-headers listener')

    // 1. opencode.ai auto-injects x-opencode-session and x-opencode-request when missing
    const opencodeHeaders = new Headers()
    headerHook(
      { provider: 'avalon-gateway-1', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1', sessionId: 'seat-1-abc' },
      opencodeHeaders,
      () => opencodeHeaders,
    )
    assert.equal(opencodeHeaders.get('x-opencode-session'), 'seat-1-abc')
    assert.ok(opencodeHeaders.get('x-opencode-request'))

    // 2. Non-opencode host stays untouched; preset x-opencode-session is preserved
    const otherHeaders = new Headers()
    headerHook(
      { provider: 'avalon-local', model: 'm', baseURL: 'https://api.example.com/v1', sessionId: 'seat-1-abc' },
      otherHeaders,
      () => otherHeaders,
    )
    assert.equal(otherHeaders.has('x-opencode-session'), false)

    const presetHeaders = new Headers({ 'x-opencode-session': 'preset-sid' })
    headerHook(
      { provider: 'avalon-gateway-1', model: 'deepseek-v4.1-flash', baseURL: 'https://sub.opencode.ai/v1', sessionId: 'seat-1-abc' },
      presetHeaders,
      () => presetHeaders,
    )
    assert.equal(presetHeaders.get('x-opencode-session'), 'preset-sid')

    // 3. Real DSH child forwards profile.headers over HTTP (gateway rejects missing x-opencode-session with 400)
    const tempRoot = mkdtempSync(join(tmpdir(), 'avalon-routing-headers-'))
    cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }))
    const baseResponder = makeResponder({ flakyCalls: 0 })
    const mock = await startMockLlmGateway((request) => {
      if (request.headers['x-opencode-session'] !== 'avalon-opencode-sid') {
        return { status: 400, body: { error: { code: 'MissingSessionID', message: 'Missing x-opencode-session' } } }
      }
      return baseResponder(request)
    })
    cleanups.push(() => mock.close())

    const storePath = join(tempRoot, 'credentials.json')
    writeStore(storePath, { [STORE_REF_ALPHA]: SECRET_ALPHA })

    const runtime = new DshAgentRuntime({
      matchId: 'm1-headers',
      dshHome: join(tempRoot, 'dsh-home'),
      stateDir: join(tempRoot, 'state'),
      cwd: REPO_ROOT,
      routing: {
        profiles: [{
          id: 'opencode-go',
          kind: 'openai-compatible',
          baseUrl: mock.openaiV1Url,
          model: 'alpha-model',
          apiKeyRef: STORE_REF_ALPHA,
          headers: {
            'x-opencode-session': 'avalon-opencode-sid',
            'x-custom-tag': 'avalon-m1',
          },
        }],
        defaultProfileId: 'opencode-go',
      },
      roles: [{ role: 'seat-1', systemPrompt: PERSONAS.merlin }],
      credentials: { storePath, envAllowlist: [] },
      defaultTurnTimeoutMs: 10_000,
    })
    cleanups.push(() => runtime.close())
    await runtime.start()

    const turn = await runtime.runTurn('seat-1', '请提议 2 人出征队伍。')
    assert.equal(turn.envelope?.action.type, 'propose_team')
    const req = mock.requests[0]
    assert.ok(req)
    assert.equal(req.headers['x-opencode-session'], 'avalon-opencode-sid')
    assert.equal(req.headers['x-custom-tag'], 'avalon-m1')
    await runtime.close()
  })
})
