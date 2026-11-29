/**
 * Local dual-protocol mock LLM gateway used by the runtime's specification
 * tests (design `tt.spec-model-routing`).
 *
 * It speaks both wire protocols the runtime supports, so one server can stand
 * in for a Messages gateway and any number of OpenAI-compatible gateways:
 * - `POST /v1/messages` — Anthropic Messages SSE (`deepseek-official`),
 * - `POST /v1/chat/completions` — OpenAI Chat Completions SSE (`openai-compatible`).
 *
 * Requests are captured verbatim (headers included) so tests can assert which
 * profile, model and credential reached the gateway, and the responder may
 * reply with a delay or an HTTP error to exercise timeout and error paths.
 *
 * @module @avalon/agent-runtime/testing/mock-llm-gateway
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

/** Wire protocol observed on one captured request. */
export type MockGatewayProtocol = 'anthropic-messages' | 'openai-completions'

/** One request as received by the mock gateway. */
export interface CapturedGatewayRequest {
  protocol: MockGatewayProtocol
  method: string
  path: string
  headers: Record<string, string | string[] | undefined>
  body: Record<string, unknown>
  receivedAt: number
}

/** One mocked reply. */
export interface MockGatewayReply {
  /** Assistant text (ignored when `status` is an error). */
  text?: string
  /** Input token count reported to the client; defaults to 120. */
  inputTokens?: number
  /** Output token count reported to the client; defaults to 42. */
  outputTokens?: number
  /** Delay before the reply is written, exercising runtime timeouts. */
  delayMs?: number
  /** HTTP status; anything outside 200-299 is written as a JSON error. */
  status?: number
  /** JSON body for a non-2xx reply. */
  body?: unknown
  /** Extra response headers. */
  headers?: Record<string, string>
}

/** Running mock gateway. */
export interface MockLlmGateway {
  readonly baseUrl: string
  /** Base URL for the Messages protocol (`llm-deepseek-api-key` appends `/v1/messages`). */
  readonly messagesUrl: string
  /** Base URL for OpenAI-compatible providers (`llm-pi-ai` appends `/chat/completions`). */
  readonly openaiV1Url: string
  readonly requests: CapturedGatewayRequest[]
  /** Drop captured requests. */
  reset(): void
  close(): Promise<void>
}

/** Start the gateway on an ephemeral loopback port. */
export async function startMockLlmGateway(
  responder: (request: CapturedGatewayRequest) => MockGatewayReply | Promise<MockGatewayReply>,
): Promise<MockLlmGateway> {
  const requests: CapturedGatewayRequest[] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const path = req.url ?? '/'
      let body: Record<string, unknown> = {}
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw) as Record<string, unknown>
        } catch {
          body = { _unparsed: raw }
        }
      }
      const protocol: MockGatewayProtocol = path.includes('chat/completions')
        ? 'openai-completions'
        : 'anthropic-messages'
      const captured: CapturedGatewayRequest = {
        protocol,
        method: req.method ?? 'GET',
        path,
        headers: { ...req.headers },
        body,
        receivedAt: Date.now(),
      }
      requests.push(captured)

      void Promise.resolve()
        .then(() => responder(captured))
        .then(async (reply) => {
          const write = () => {
            const status = reply.status ?? 200
            const headers = {
              'cache-control': 'no-cache',
              connection: 'keep-alive',
              ...(reply.headers ?? {}),
            }
            if (status < 200 || status >= 300) {
              res.writeHead(status, { ...headers, 'content-type': 'application/json' })
              res.end(JSON.stringify(reply.body ?? { error: { message: 'mock gateway error' } }))
              return
            }
            res.writeHead(200, { ...headers, 'content-type': 'text/event-stream' })
            if (protocol === 'openai-completions') {
              const model = typeof body.model === 'string' ? body.model : 'mock-openai'
              const inputTokens = reply.inputTokens ?? 120
              const outputTokens = reply.outputTokens ?? 42
              const frames = [
                JSON.stringify({
                  id: `chatcmpl-${requests.length}`,
                  object: 'chat.completion.chunk',
                  model,
                  choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
                }),
                JSON.stringify({
                  id: `chatcmpl-${requests.length}`,
                  object: 'chat.completion.chunk',
                  model,
                  choices: [{ index: 0, delta: { content: reply.text ?? '' }, finish_reason: null }],
                }),
                JSON.stringify({
                  id: `chatcmpl-${requests.length}`,
                  object: 'chat.completion.chunk',
                  model,
                  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                  usage: {
                    prompt_tokens: inputTokens,
                    completion_tokens: outputTokens,
                    total_tokens: inputTokens + outputTokens,
                  },
                }),
                '[DONE]',
              ]
              for (const frame of frames) res.write(`data: ${frame}\n\n`)
              res.end()
              return
            }

            const model = typeof body.model === 'string' ? body.model : 'deepseek-v4-flash'
            const inputTokens = reply.inputTokens ?? 120
            const outputTokens = reply.outputTokens ?? 42
            const frames = [
              {
                type: 'message_start',
                message: {
                  id: `msg_${requests.length}`,
                  model,
                  usage: { input_tokens: inputTokens, output_tokens: 0 },
                },
              },
              { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
              { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.text ?? '' } },
              { type: 'content_block_stop', index: 0 },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: outputTokens } },
              { type: 'message_stop' },
            ]
            for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`)
            res.end()
          }
          if (reply.delayMs !== undefined && reply.delayMs > 0) setTimeout(write, reply.delayMs)
          else write()
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'mock responder failed' } }))
        })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('mock gateway failed to bind')
  const baseUrl = `http://127.0.0.1:${address.port}`
  return {
    baseUrl,
    messagesUrl: baseUrl,
    openaiV1Url: `${baseUrl}/v1`,
    requests,
    reset: () => requests.splice(0),
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}

/** Extract the system prompt text from either protocol's request body. */
export function extractSystemText(request: CapturedGatewayRequest): string {
  if (request.protocol === 'anthropic-messages') {
    const system = request.body.system
    if (typeof system === 'string') return system
    if (Array.isArray(system)) {
      return system
        .map((block: unknown) => (typeof (block as { text?: unknown })?.text === 'string'
          ? (block as { text: string }).text
          : JSON.stringify(block)))
        .join('\n')
    }
    return ''
  }
  const messages = Array.isArray(request.body.messages) ? request.body.messages : []
  return messages
    .filter((message: unknown) => (message as { role?: string })?.role === 'system')
    .map((message: unknown) => {
      const content = (message as { content?: unknown }).content
      return typeof content === 'string' ? content : JSON.stringify(content)
    })
    .join('\n')
}

/** Extract the API key a request carried, whichever header the protocol used. */
export function extractApiKeyHeader(request: CapturedGatewayRequest): string | undefined {
  const authorization = request.headers.authorization
  if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) return authorization.slice(7)
  const apiKey = request.headers['x-api-key']
  return typeof apiKey === 'string' ? apiKey : undefined
}
