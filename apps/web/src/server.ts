/**
 * Local single-player web desktop server (design `d.web-ui`, `r.local-web-play`).
 *
 * Node's built-in `http` module only: no bundler, no framework, no account
 * system and no public deployment. The server exposes:
 * - `/api/model-config` for the settings page (write-only credentials),
 * - `/api/matches/**` for the tabletop UI (create, read, act, resume, abort, SSE),
 * - the static browser application from `apps/web/public`.
 *
 * The game logic sits behind `GameController`; stage 3A injects the demo
 * controller and stage 3B injects the real `GameEngine` + Avalon module without
 * touching the HTTP layer.
 *
 * @module @avalon/web/server
 */

// design: avalon#r.local-web-play
// design: avalon#vr.e8-refresh

import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { ServerResponse } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EngineAvalonController } from './engine-controller.ts'
import { ModelConfigError, ModelConfigService } from './model-config.ts'
import type { GameController, HumanSubmission, MatchView } from './types.ts'

/** Default request body cap. */
const MAX_BODY_BYTES = 1_000_000

/** SSE heartbeat interval. */
const SSE_HEARTBEAT_MS = 15_000

/** Content types served from `public/`. */
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

/** Options for {@link createWebApp}. */
export interface WebAppOptions {
  /** Directory holding settings, credentials and match files. */
  dataDir: string
  /** Directory holding the browser application; defaults to `../public`. */
  publicDir?: string
  /** Injected controller; defaults to the demo Avalon controller. */
  controller?: GameController
  /** Inject a prepared settings service (tests may preload it). */
  modelConfig?: ModelConfigService
  /** Block match creation until models and credentials are configured; default true. */
  requireModelConfig?: boolean
  /** Default workspace shown in diagnostics. */
  repoRoot?: string
}

/** Running web application. */
export interface WebApp {
  readonly server: Server
  readonly controller: GameController
  readonly modelConfig: ModelConfigService
  readonly dataDir: string
  listen(port?: number, host?: string): Promise<{ host: string; port: number }>
  close(): Promise<void>
}

/** HTTP error with a status code and machine-readable body. */
class HttpError extends Error {
  readonly status: number
  readonly code: string
  readonly extra: Record<string, unknown>

  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
    this.extra = extra
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  })
  response.end(payload)
}

async function readJsonBody(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > limit) throw new HttpError(413, 'ERR_BODY_TOO_LARGE', 'request body too large')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim().length === 0) return {}
  try {
    return JSON.parse(raw) as unknown
  } catch {
    throw new HttpError(400, 'ERR_INVALID_JSON', 'request body must be valid JSON')
  }
}

function issuePayload(error: unknown): Record<string, unknown> {
  if (error instanceof ModelConfigError) return { errors: error.issues }
  if (error instanceof HttpError) return { code: error.code, message: error.message, ...error.extra }
  return { code: 'ERR_INTERNAL', message: error instanceof Error ? error.message : String(error) }
}

function parseSubmission(body: unknown): HumanSubmission {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(400, 'ERR_INVALID_SCHEMA', 'body must be a JSON object')
  }
  const record = body as Record<string, unknown>
  const action = record.action
  if (typeof action !== 'object' || action === null || Array.isArray(action)) {
    throw new HttpError(400, 'ERR_INVALID_SCHEMA', 'action must be an object')
  }
  const key = record.idempotencyKey
  if (typeof key !== 'string' || key.trim().length === 0 || key.length > 128) {
    throw new HttpError(400, 'ERR_INVALID_SCHEMA', 'idempotencyKey must be a non-empty string (max 128 chars)')
  }
  const speech = record.publicSpeech
  if (speech !== undefined && typeof speech !== 'string') {
    throw new HttpError(400, 'ERR_INVALID_SCHEMA', 'publicSpeech must be a string when present')
  }
  return {
    action: action as Record<string, unknown>,
    ...(speech === undefined ? {} : { publicSpeech: speech }),
    idempotencyKey: key,
  }
}

/** Create the local web application; the returned server is not listening yet. */
export function createWebApp(options: WebAppOptions): WebApp {
  const publicDir = resolve(options.publicDir ?? join(import.meta.dirname, '..', 'public'))
  const modelConfig = options.modelConfig ?? new ModelConfigService({ dataDir: options.dataDir })
  if (options.modelConfig === undefined) modelConfig.load()
  const controller = options.controller ?? new EngineAvalonController({ dataDir: options.dataDir, modelConfig })
  const requireModelConfig = options.requireModelConfig !== false

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (error instanceof ModelConfigError) {
        sendJson(response, 400, { errors: error.issues, message: error.message })
        return
      }
      const status = error instanceof HttpError ? error.status : 500
      sendJson(response, status, issuePayload(error))
    })
  })

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const method = request.method ?? 'GET'

    if (path === '/api/health' && method === 'GET') {
      sendJson(response, 200, {
        ok: true,
        controller: controller.kind,
        matches: controller.listMatchIds().length,
        dataDir: options.dataDir,
      })
      return
    }

    if (path === '/api/model-config' && method === 'GET') {
      sendJson(response, 200, modelConfig.sanitizedView())
      return
    }

    if (path === '/api/model-config' && method === 'PUT') {
      const body = await readJsonBody(request)
      const updated = modelConfig.update(body)
      await controller.invalidatePausedRuntimes?.()
      sendJson(response, 200, { config: updated.config, validation: updated.validation })
      return
    }

    if (path === '/api/model-config/validate' && method === 'POST') {
      const body = await readJsonBody(request)
      const hasBody = body !== null && typeof body === 'object' && Object.keys(body as Record<string, unknown>).length > 0
      sendJson(response, 200, modelConfig.validate(hasBody ? body : undefined))
      return
    }

    if (path === '/api/matches' && method === 'POST') {
      if (requireModelConfig) {
        try {
          modelConfig.routingForMatch()
        } catch (error) {
          if (error instanceof ModelConfigError) {
            throw new HttpError(400, 'ERR_MODEL_CONFIG_NOT_READY', 'configure models and credentials before starting a match', {
              errors: error.issues,
            })
          }
          throw error
        }
      }
      const body = (await readJsonBody(request)) as Record<string, unknown>
      const view = await controller.createMatch({
        ...(typeof body.humanSeatId === 'string' ? { humanSeatId: body.humanSeatId } : {}),
        ...(typeof body.seed === 'string' ? { seed: body.seed } : {}),
        ...(typeof body.displayName === 'string' ? { displayName: body.displayName } : {}),
      })
      sendJson(response, 201, { view })
      return
    }

    const matchMatch = /^\/api\/matches\/([A-Za-z0-9._-]{1,64})(\/[a-z/]*)?$/.exec(path)
    if (matchMatch !== null) {
      const matchId = matchMatch[1] as string
      const suffix = matchMatch[2] ?? ''

      if (suffix === '' && method === 'GET') {
        const view = controller.getMatch(matchId)
        if (view === undefined) throw new HttpError(404, 'ERR_MATCH_NOT_FOUND', 'match not found')
        sendJson(response, 200, { view })
        return
      }

      if (suffix === '/action' && method === 'POST') {
        if (controller.getMatch(matchId) === undefined) {
          throw new HttpError(404, 'ERR_MATCH_NOT_FOUND', 'match not found')
        }
        const submission = parseSubmission(await readJsonBody(request))
        const outcome = await controller.submitAction(matchId, submission)
        if (!outcome.ok) {
          const status = outcome.error.code === 'ERR_MATCH_NOT_FOUND'
            ? 404
            : outcome.error.code === 'ERR_MATCH_PAUSED' || outcome.error.code === 'ERR_MATCH_TERMINAL'
              ? 409
              : 400
          throw new HttpError(status, outcome.error.code, outcome.error.message)
        }
        sendJson(response, 200, { view: outcome.view, duplicate: outcome.duplicate })
        return
      }

      if (suffix === '/resume' && method === 'POST') {
        const view = await controller.resume(matchId)
        if (view === undefined) throw new HttpError(404, 'ERR_MATCH_NOT_FOUND', 'match not found')
        sendJson(response, 200, { view })
        return
      }

      if (suffix === '/abort' && method === 'POST') {
        const body = (await readJsonBody(request)) as Record<string, unknown>
        const view = await controller.abort(matchId, typeof body.reason === 'string' ? body.reason : undefined)
        if (view === undefined) throw new HttpError(404, 'ERR_MATCH_NOT_FOUND', 'match not found')
        sendJson(response, 200, { view })
        return
      }

      if (suffix === '/dev/pause' && method === 'POST') {
        if (controller.kind !== 'demo' || controller.simulateTechPause === undefined) {
          throw new HttpError(404, 'ERR_NOT_FOUND', 'unknown route')
        }
        const view = controller.simulateTechPause(matchId)
        if (view === undefined) throw new HttpError(404, 'ERR_MATCH_NOT_FOUND', 'match not found')
        sendJson(response, 200, { view })
        return
      }

      if (suffix === '/events' && method === 'GET') {
        streamEvents(request, response, matchId)
        return
      }

      throw new HttpError(404, 'ERR_NOT_FOUND', 'unknown route')
    }

    if (path.startsWith('/api/')) throw new HttpError(404, 'ERR_NOT_FOUND', 'unknown route')

    if (method === 'GET') {
      serveStatic(response, publicDir, path)
      return
    }

    throw new HttpError(405, 'ERR_METHOD_NOT_ALLOWED', 'method not allowed')
  }

  function streamEvents(request: IncomingMessage, response: ServerResponse, matchId: string): void {
    const initial = controller.getMatch(matchId)
    if (initial === undefined) throw new HttpError(404, 'ERR_MATCH_NOT_FOUND', 'match not found')

    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-content-type-options': 'nosniff',
    })
    const write = (event: string, data: unknown): void => {
      response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    write('snapshot', initial)

    const unsubscribe = controller.subscribe(matchId, (view) => write('update', view))
    const heartbeat = setInterval(() => {
      response.write(': heartbeat\n\n')
    }, SSE_HEARTBEAT_MS)
    heartbeat.unref()

    request.on('close', () => {
      clearInterval(heartbeat)
      unsubscribe()
      response.end()
    })
  }

  function serveStatic(response: ServerResponse, root: string, path: string): void {
    const relative = path === '/' ? 'index.html' : path.replace(/^\/+/, '')
    const target = resolve(root, relative)
    if (target !== root && !target.startsWith(`${root}${sep}`)) {
      throw new HttpError(403, 'ERR_FORBIDDEN', 'path traversal is not allowed')
    }
    if (!existsSync(target) || !statSync(target).isFile()) {
      throw new HttpError(404, 'ERR_NOT_FOUND', 'asset not found')
    }
    const body = readFileSync(target)
    response.writeHead(200, {
      'content-type': CONTENT_TYPES[extname(target)] ?? 'application/octet-stream',
      'content-length': body.length,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    })
    response.end(body)
  }

  return {
    server,
    controller,
    modelConfig,
    dataDir: options.dataDir,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(port, host, () => {
          server.off('error', rejectListen)
          const address = server.address()
          if (address === null || typeof address === 'string') {
            rejectListen(new Error('failed to read server address'))
            return
          }
          resolveListen({ host, port: address.port })
        })
      })
    },
    async close() {
      await controller.close()
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error !== undefined) rejectClose(error)
          else resolveClose()
        })
        server.closeAllConnections()
      })
    },
  }
}

/** Repository root, used by `main.ts` for defaults. */
export function repositoryRoot(): string {
  return resolve(fileURLToPath(new URL('../../..', import.meta.url)))
}

/** Build a match view snapshot for tests and diagnostics. */
export function summarizeView(view: MatchView): Record<string, unknown> {
  return {
    matchId: view.matchId,
    phase: view.phase,
    status: view.status,
    round: view.questRound,
    leader: view.leaderSeatId,
    humanSeat: view.human.seatId,
    role: view.human.role,
  }
}
