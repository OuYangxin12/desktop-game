/**
 * Model settings API tests (design `r.model-config`, `inv.no-secret-log`):
 * - an unconfigured install cannot start a match,
 * - profiles, default model and per-role overrides round-trip,
 * - API keys are write-only: the responses only expose a masked hint,
 * - illegal configurations are rejected with typed issues,
 * - the credential file is owner-only.
 */

// design: avalon#r.model-config

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { startMockLlmGateway } from '../../../packages/agent-runtime/src/testing/mock-llm-gateway.ts'
import { EngineAvalonController } from '../src/engine-controller.ts'
import { ModelConfigService } from '../src/model-config.ts'
import { createWebApp } from '../src/server.ts'
import { call, configureModels, startTestApp, type TestContext } from './harness.ts'

describe('web model settings API', () => {
  const contexts: TestContext[] = []

  afterEach(async () => {
    for (const context of contexts.splice(0).reverse()) await context.close()
  })

  async function boot(options: { requireModelConfig?: boolean } = {}): Promise<TestContext> {
    const context = await startTestApp(options)
    contexts.push(context)
    return context
  }

  it('starts empty and blocks match creation until configured', async () => {
    const context = await boot()
    const empty = await call(context.baseUrl, '/api/model-config')
    assert.equal(empty.status, 200)
    assert.deepEqual(empty.body.profiles, [])
    assert.equal(empty.body.defaultProfileId, null)

    const blocked = await call(context.baseUrl, '/api/matches', { method: 'POST', body: {} })
    assert.equal(blocked.status, 400)
    assert.equal(blocked.body.code, 'ERR_MODEL_CONFIG_NOT_READY')
    assert.ok(Array.isArray(blocked.body.errors))
    assert.equal(blocked.body.errors[0].code, 'ERR_MODEL_CONFIG_EMPTY')

    const configured = await configureModels(context.baseUrl)
    assert.equal(configured.status, 200, JSON.stringify(configured.body))

    const created = await call(context.baseUrl, '/api/matches', { method: 'POST', body: { humanSeatId: 'seat-1' } })
    assert.equal(created.status, 201)
    assert.equal(created.body.view.human.seatId, 'seat-1')
  })

  it('stores credentials write-only and never echoes them', async () => {
    const context = await boot()
    const saved = await configureModels(context.baseUrl)
    assert.equal(saved.status, 200)
    assert.equal(saved.text.includes('test-ds-key-12345678'), false, 'save response must not echo the key')
    assert.equal(saved.text.includes('test-local-key-87654321'), false, 'save response must not echo the key')

    const view = await call(context.baseUrl, '/api/model-config')
    assert.equal(view.status, 200)
    assert.equal(view.text.includes('test-ds-key-12345678'), false, 'GET must not echo the key')
    const ds = view.body.profiles.find((profile: { id: string }) => profile.id === 'ds')
    assert.equal(ds.credential.configured, true)
    assert.match(ds.credential.hint, /^••••5678$/)
    assert.equal(view.body.credentialRefs.includes('TEST_DS_KEY'), true)

    assert.equal(view.body.defaultProfileId, 'ds')
    assert.equal(view.body.roleOverrides['seat-1'], 'local')
    assert.equal(context.app.modelConfig.credentialFileMode(), '600', 'credential store must be owner-only')
  })

  it('rejects illegal configurations with typed issues', async () => {
    const context = await boot()

    const unknownDefault = await configureModels(context.baseUrl, { defaultProfileId: 'missing' })
    assert.equal(unknownDefault.status, 400)
    assert.equal(unknownDefault.body.errors[0].code, 'ERR_MODEL_CONFIG_UNKNOWN_DEFAULT')

    const embeddedCredential = await configureModels(context.baseUrl, {
      profiles: [{
        id: 'bad',
        kind: 'openai-compatible',
        baseUrl: 'https://user:pass@example.com/v1',
        model: 'm',
        apiKeyRef: 'TEST_DS_KEY',
      }],
    })
    assert.equal(embeddedCredential.status, 400)
    assert.equal(embeddedCredential.body.errors[0].code, 'ERR_MODEL_CONFIG_INVALID_FIELD')

    const duplicateDeepSeek = await configureModels(context.baseUrl, {
      profiles: [
        { id: 'a', kind: 'deepseek-official', baseUrl: 'http://127.0.0.1:1', model: 'm1', apiKeyRef: 'TEST_DS_KEY' },
        { id: 'b', kind: 'deepseek-official', baseUrl: 'http://127.0.0.1:2', model: 'm2', apiKeyRef: 'TEST_DS_KEY' },
      ],
      roleOverrides: {},
    })
    assert.equal(duplicateDeepSeek.status, 400)
    assert.equal(duplicateDeepSeek.body.errors[0].code, 'ERR_MODEL_CONFIG_PROVIDER_ROUTE_CONFLICT')

    const unknownOverride = await configureModels(context.baseUrl, { roleOverrides: { 'seat-1': 'nope' } })
    assert.equal(unknownOverride.status, 400)
    assert.equal(unknownOverride.body.errors[0].code, 'ERR_MODEL_CONFIG_UNKNOWN_PROFILE')

    const unknownRole = await configureModels(context.baseUrl, { roleOverrides: { 'seat-9': 'local' } })
    assert.equal(unknownRole.status, 400)
    assert.equal(unknownRole.body.errors[0].code, 'ERR_MODEL_CONFIG_UNKNOWN_ROLE')
  })

  it('reports missing credentials as warnings and blocks the match', async () => {
    const context = await boot()
    const candidate = {
      profiles: [{
        id: 'local',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1/v1',
        model: 'local-model',
        apiKeyRef: 'NEW_MISSING_KEY',
      }],
      defaultProfileId: 'local',
      roleOverrides: {},
    }

    const validation = await call(context.baseUrl, '/api/model-config/validate', { method: 'POST', body: candidate })
    assert.equal(validation.status, 200)
    assert.equal(validation.body.ok, false)
    assert.equal(validation.body.errors.length, 0)
    assert.equal(validation.body.warnings[0].code, 'ERR_MODEL_CREDENTIAL_MISSING')
    assert.equal(validation.text.includes('secret'), false)

    // Saving is allowed, but starting a match stays blocked until the key exists.
    const saved = await call(context.baseUrl, '/api/model-config', { method: 'PUT', body: candidate })
    assert.equal(saved.status, 200)
    const blocked = await call(context.baseUrl, '/api/matches', { method: 'POST', body: {} })
    assert.equal(blocked.status, 400)
    assert.equal(blocked.body.code, 'ERR_MODEL_CONFIG_NOT_READY')

    const withKey = await call(context.baseUrl, '/api/model-config', {
      method: 'PUT',
      body: { ...candidate, credentials: { NEW_MISSING_KEY: 'fresh-secret-abcdef' } },
    })
    assert.equal(withKey.status, 200)
    assert.equal(withKey.text.includes('fresh-secret-abcdef'), false)
    const created = await call(context.baseUrl, '/api/matches', { method: 'POST', body: {} })
    assert.equal(created.status, 201)
  })

  it('strips Bearer prefix and whitespace when saving credentials', async () => {
    const context = await boot()
    const saved = await call(context.baseUrl, '/api/model-config', {
      method: 'PUT',
      body: {
        profiles: [{
          id: 'gateway-1',
          kind: 'openai-compatible',
          baseUrl: 'https://opencode.ai/inference/go/openai/v1',
          model: 'deepseek-v4.1-flash',
          apiKeyRef: 'TEST_BEARER_KEY',
        }],
        defaultProfileId: 'gateway-1',
        credentials: {
          TEST_BEARER_KEY: '   Bearer   sk-clean-secret-4321   ',
        },
      },
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.text.includes('sk-clean-secret-4321'), false)
    assert.equal(saved.text.includes('Bearer'), false)
    assert.equal(saved.body.config.profiles[0].credential.hint, '••••4321')
  })

  it('rebuilds the DSH runtime on resume after updating model-config', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'tt-avalon-resume-rebuild-'))
    const mock = await startMockLlmGateway((request) => {
      if (request.path.startsWith('/bad/')) {
        return { status: 404, body: { error: { message: 'bad endpoint path' } } }
      }
      const messages = Array.isArray(request.body.messages) ? request.body.messages : []
      let prompt = ''
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i] as { role?: string; content?: unknown }
        if (msg?.role === 'user') {
          prompt = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
          break
        }
      }
      const phase = /当前阶段：([A-Z_]+)/.exec(prompt)?.[1] ?? 'SETUP'
      if (phase === 'TEAM_PROPOSAL') {
        return {
          text: JSON.stringify({
            privateThought: '提议队员',
            publicSpeech: '我提议 seat-1 和 seat-2。',
            action: { type: 'propose_team', team: ['seat-1', 'seat-2'] },
          }),
        }
      }
      if (phase === 'TEAM_VOTE') {
        return {
          text: JSON.stringify({
            privateThought: '赞成队伍',
            action: { type: 'vote', vote: 'approve' },
          }),
        }
      }
      return {
        text: JSON.stringify({
          privateThought: '发言观察',
          publicSpeech: phase === 'SETUP' ? '第 1 轮开始。' : '继续观察。',
          action: { type: 'speak_only' },
        }),
      }
    })
    const modelConfig = new ModelConfigService({ dataDir })
    modelConfig.load()
    const controller = new EngineAvalonController({
      dataDir,
      modelConfig,
      defaultAgentTimeoutMs: 10_000,
      retryBackoffMs: 1,
    })
    const app = createWebApp({ dataDir, controller, modelConfig, requireModelConfig: true })
    const addr = await app.listen(0, '127.0.0.1')
    const baseUrl = `http://127.0.0.1:${addr.port}`
    contexts.push({
      app,
      baseUrl,
      dataDir,
      async close() {
        await app.close()
        await mock.close()
        rmSync(dataDir, { recursive: true, force: true })
      },
    })

    const initialSave = await call(baseUrl, '/api/model-config', {
      method: 'PUT',
      body: {
        profiles: [{
          id: 'gateway-1',
          kind: 'openai-compatible',
          baseUrl: `${mock.baseUrl}/bad/v1`,
          model: 'mock-model',
          apiKeyRef: 'TEST_RESUME_KEY',
        }],
        defaultProfileId: 'gateway-1',
        credentials: { TEST_RESUME_KEY: 'Bearer mock-resume-token-7788' },
      },
    })
    assert.equal(initialSave.status, 200)

    // Pick seat-5 as human so GM + seat-1..4 hit the bad endpoint and pause at PAUSED_TECH_ERROR.
    const created = await call(baseUrl, '/api/matches', {
      method: 'POST',
      body: { humanSeatId: 'seat-5', seed: 'seed-resume-rebuild' },
    })
    assert.equal(created.status, 201)
    const matchId = created.body.view.matchId as string

    let current = created.body.view as { status: string; paused?: { reason: string } }
    const deadline = Date.now() + 15_000
    while (current.status !== 'PAUSED_TECH_ERROR' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
      const poll = await call(baseUrl, `/api/matches/${matchId}`)
      current = poll.body.view
    }
    assert.equal(current.status, 'PAUSED_TECH_ERROR')
    assert.match(current.paused?.reason ?? '', /ERR_AGENT_REQUEST_FAILED/)

    const badCountBeforeFix = mock.requests.length
    assert.ok(badCountBeforeFix > 0)

    const fixedSave = await call(baseUrl, '/api/model-config', {
      method: 'PUT',
      body: {
        profiles: [{
          id: 'gateway-1',
          kind: 'openai-compatible',
          baseUrl: `${mock.baseUrl}/good/v1`,
          model: 'mock-model',
          apiKeyRef: 'TEST_RESUME_KEY',
        }],
        defaultProfileId: 'gateway-1',
      },
    })
    assert.equal(fixedSave.status, 200)

    const resumed = await call(baseUrl, `/api/matches/${matchId}/resume`, { method: 'POST', body: {} })
    assert.equal(resumed.status, 200)

    const resumeDeadline = Date.now() + 15_000
    let afterResume = resumed.body.view as { status: string; phase: string }
    while (afterResume.status === 'AI_THINKING' && Date.now() < resumeDeadline) {
      await new Promise((r) => setTimeout(r, 100))
      const poll = await call(baseUrl, `/api/matches/${matchId}`)
      afterResume = poll.body.view
    }
    assert.notEqual(afterResume.status, 'PAUSED_TECH_ERROR')
    assert.ok(mock.requests.slice(badCountBeforeFix).some((req) => req.path.startsWith('/good/')))
  })
})
