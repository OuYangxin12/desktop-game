/**
 * Test harness for the local web desktop: boots the real HTTP server on an
 * ephemeral port with a throwaway data directory.
 *
 * @module @avalon/web/tests/harness
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DemoAvalonController } from '../src/demo-controller.ts'
import { createWebApp, type WebApp } from '../src/server.ts'
import type { GameController, MatchView } from '../src/types.ts'

/** Running test server. */
export interface TestContext {
  app: WebApp
  baseUrl: string
  dataDir: string
  close(): Promise<void>
}

/** Start the web app with a temporary data directory (defaults to DemoAvalonController for unit tests). */
export async function startTestApp(options: { requireModelConfig?: boolean; controller?: GameController } = {}): Promise<TestContext> {
  const dataDir = mkdtempSync(join(tmpdir(), 'tt-avalon-web-'))
  const controller = options.controller ?? new DemoAvalonController({ dataDir })
  const app = createWebApp({ dataDir, controller, requireModelConfig: options.requireModelConfig ?? true })
  const address = await app.listen(0, '127.0.0.1')
  const baseUrl = `http://127.0.0.1:${address.port}`
  return {
    app,
    baseUrl,
    dataDir,
    async close() {
      await app.close()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

/** Raw HTTP call that never throws on non-2xx. */
export async function call(
  baseUrl: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = {}
  let payload: string | undefined
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(init.body)
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(payload === undefined ? {} : { body: payload }),
  })
  const text = await response.text()
  let body: unknown = null
  if (text.length > 0) {
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
  }
  return { status: response.status, body, text }
}

/** Create the default two-profile configuration used by web tests. */
export async function configureModels(
  baseUrl: string,
  override: Record<string, unknown> = {},
): Promise<{ status: number; body: any; text: string }> {
  return call(baseUrl, '/api/model-config', {
    method: 'PUT',
    body: {
      profiles: [
        {
          id: 'ds',
          kind: 'deepseek-official',
          displayName: 'DeepSeek 官方',
          baseUrl: 'http://127.0.0.1:1/anthropic',
          model: 'deepseek-v4-flash',
          apiKeyRef: 'TEST_DS_KEY',
          maxTokens: 1024,
        },
        {
          id: 'local',
          kind: 'openai-compatible',
          displayName: '本地网关',
          baseUrl: 'http://127.0.0.1:1/v1',
          model: 'local-model',
          apiKeyRef: 'TEST_LOCAL_KEY',
        },
      ],
      defaultProfileId: 'ds',
      roleOverrides: { 'seat-1': 'local' },
      credentials: {
        TEST_DS_KEY: 'test-ds-key-12345678',
        TEST_LOCAL_KEY: 'test-local-key-87654321',
      },
      ...override,
    },
  })
}

/** Create a match and return its view. */
export async function createMatch(
  baseUrl: string,
  input: { seed?: string; humanSeatId?: string } = {},
): Promise<MatchView> {
  const response = await call(baseUrl, '/api/matches', { method: 'POST', body: input })
  if (response.status !== 201) {
    throw new Error(`createMatch failed: ${response.status} ${response.text}`)
  }
  return response.body.view as MatchView
}

/** Submit one action and return the status plus parsed body. */
export async function submitAction(
  baseUrl: string,
  matchId: string,
  action: Record<string, unknown>,
  idempotencyKey: string,
  publicSpeech?: string,
): Promise<{ status: number; body: any }> {
  return call(baseUrl, `/api/matches/${matchId}/action`, {
    method: 'POST',
    body: { action, idempotencyKey, ...(publicSpeech === undefined ? {} : { publicSpeech }) },
  })
}
