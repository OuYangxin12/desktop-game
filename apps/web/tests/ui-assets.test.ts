/**
 * Static asset and red-line tests for the web desktop:
 * - the browser application and stylesheet are served,
 * - the served frontend never references AI private thought,
 * - path traversal is refused,
 * - unknown API routes answer with a JSON error instead of HTML.
 */

// design: avalon#inv.zero-leak
// design: avalon#c.scope-mvp

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { call, startTestApp, type TestContext } from './harness.ts'

describe('web static assets and red lines', () => {
  const contexts: TestContext[] = []

  afterEach(async () => {
    for (const context of contexts.splice(0).reverse()) await context.close()
  })

  async function boot(): Promise<TestContext> {
    const context = await startTestApp()
    contexts.push(context)
    return context
  }

  it('serves the tabletop shell, script and stylesheet', async () => {
    const context = await boot()

    const index = await call(context.baseUrl, '/')
    assert.equal(index.status, 200)
    assert.match(index.text, /阿瓦隆/)
    assert.match(index.text, /\/app\.js/)
    assert.match(index.text, /\/styles\.css/)

    const script = await call(context.baseUrl, '/app.js')
    assert.equal(script.status, 200)
    assert.match(script.text, /EventSource/)
    assert.match(script.text, /idempotencyKey/)
    assert.equal(script.text.includes('privateThought'), false, 'frontend must not know the field at all')

    const css = await call(context.baseUrl, '/styles.css')
    assert.equal(css.status, 200)
    assert.match(css.text, /--bg/)

    const html = index.text
    assert.equal(html.includes('privateThought'), false)
  })

  it('refuses path traversal and answers unknown API routes with JSON', async () => {
    const context = await boot()

    const traversal = await call(context.baseUrl, '/..%2f..%2fpackage.json')
    assert.ok([403, 404].includes(traversal.status), `unexpected status ${traversal.status}`)
    assert.equal(traversal.text.includes('"name": "agent-native-tabletop"'), false)

    const unknownApi = await call(context.baseUrl, '/api/does-not-exist')
    assert.equal(unknownApi.status, 404)
    assert.equal(unknownApi.body.code, 'ERR_NOT_FOUND')

    const wrongMethod = await call(context.baseUrl, '/api/model-config', { method: 'DELETE' })
    assert.equal(wrongMethod.status, 404)
  })
})
