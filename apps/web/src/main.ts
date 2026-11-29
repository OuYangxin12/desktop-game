/**
 * CLI entry of the local Avalon web desktop.
 *
 * @module @avalon/web/main
 */

// design: avalon#c.scope-mvp

import { join } from 'node:path'
import { createWebApp, repositoryRoot } from './server.ts'

const dataDir = process.env.AVALON_WEB_DATA_DIR ?? join(repositoryRoot(), 'apps/web/data')
const port = Number(process.env.AVALON_WEB_PORT ?? '8787')
const host = process.env.AVALON_WEB_HOST ?? '127.0.0.1'

const app = createWebApp({ dataDir })
const address = await app.listen(port, host)

console.log(`[avalon-web] http://${address.host}:${address.port}`)
console.log(`[avalon-web] controller=${app.controller.kind} data=${dataDir}`)
console.log('[avalon-web] 按 Ctrl+C 停止服务')

let closing = false
const shutdown = async (signal: string): Promise<void> => {
  if (closing) return
  closing = true
  console.log(`[avalon-web] ${signal}：正在关闭`)
  await app.close()
  process.exit(0)
}

process.on('SIGINT', () => { void shutdown('SIGINT') })
process.on('SIGTERM', () => { void shutdown('SIGTERM') })
