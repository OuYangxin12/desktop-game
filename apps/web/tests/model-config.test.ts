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
import { afterEach, describe, it } from 'node:test'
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
})
