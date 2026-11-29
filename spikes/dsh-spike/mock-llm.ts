/**
 * Dual-protocol local SSE mock server for DSH spike & smoke tests:
 * - Anthropic Messages API (/v1/messages) for llm-deepseek-api-key
 * - OpenAI Chat Completions API (/v1/chat/completions) for llm-pi-ai
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export interface CapturedLlmRequest {
  protocol: 'anthropic-messages' | 'openai-completions'
  path: string
  headers: Record<string, string | string[] | undefined>
  body: Record<string, unknown>
  receivedAt: number
}

export interface MockLlmReply {
  text: string
  inputTokens?: number
  outputTokens?: number
  delayMs?: number
}

export interface MockLlmInstance {
  readonly baseUrl: string
  readonly messagesUrl: string
  readonly openaiV1Url: string
  readonly requests: CapturedLlmRequest[]
  close(): Promise<void>
}

export async function startDualMockLlmServer(
  responder: (req: CapturedLlmRequest) => MockLlmReply,
): Promise<MockLlmInstance> {
  const requests: CapturedLlmRequest[] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const urlPath = req.url ?? '/'
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {}
      const isOpenAi = urlPath.includes('chat/completions')
      const captured: CapturedLlmRequest = {
        protocol: isOpenAi ? 'openai-completions' : 'anthropic-messages',
        path: urlPath,
        headers: { ...req.headers },
        body,
        receivedAt: Date.now(),
      }
      requests.push(captured)

      const reply = responder(captured)
      const inputTokens = reply.inputTokens ?? 120
      const outputTokens = reply.outputTokens ?? 42
      const send = () => {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        if (isOpenAi) {
          const model = typeof body.model === 'string' ? body.model : 'mock-openai'
          const events = [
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
              choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }],
            }),
            JSON.stringify({
              id: `chatcmpl-${requests.length}`,
              object: 'chat.completion.chunk',
              model,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
            }),
            '[DONE]',
          ]
          for (const frame of events) {
            res.write(`data: ${frame}\n\n`)
          }
          res.end()
          return
        }

        const model = typeof body.model === 'string' ? body.model : 'deepseek-v4-flash'
        const events = [
          { type: 'message_start', message: { id: `msg_${requests.length}`, model, usage: { input_tokens: inputTokens, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.text } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: outputTokens } },
          { type: 'message_stop' },
        ]
        for (const frame of events) {
          res.write(`data: ${JSON.stringify(frame)}\n\n`)
        }
        res.end()
      }

      if (reply.delayMs && reply.delayMs > 0) {
        setTimeout(send, reply.delayMs)
      } else {
        send()
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('failed to bind mock server')
  const baseUrl = `http://127.0.0.1:${address.port}`
  return {
    baseUrl,
    messagesUrl: `${baseUrl}`,
    openaiV1Url: `${baseUrl}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}
