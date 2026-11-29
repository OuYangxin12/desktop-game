/**
 * Local JSONL event/audit persistence and atomic snapshot storage.
 * All file I/O stays strictly within the configured `dataDir`.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AuditEntry, GameEvent, PersistedMatchSnapshot } from './types.ts'

const HEURISTIC_SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._-]{8,}/gi,
]

/**
 * Redacts explicit secret values and common credential patterns before writing
 * logs, snapshots, or error strings.
 */
// design: avalon#inv.no-secret-log
export function redactSecretsInText(input: string, extraSecrets: readonly string[] = []): string {
  let out = input
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
  for (const pattern of HEURISTIC_SECRET_PATTERNS) {
    out = out.replace(pattern, (match) => {
      if (match.toLowerCase().startsWith('bearer ')) {
        return 'Bearer [REDACTED]'
      }
      return '[REDACTED]'
    })
  }
  return out
}

export function redactUnknown<T>(value: T, extraSecrets: readonly string[] = []): T {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) return value
  const redacted = redactSecretsInText(serialized, extraSecrets)
  return JSON.parse(redacted) as T
}

export class JsonlMatchStore {
  private readonly dataDir: string
  private readonly secrets: readonly string[]

  constructor(dataDir: string, secretValuesToRedact: readonly string[] = []) {
    this.dataDir = dataDir
    this.secrets = secretValuesToRedact
    mkdirSync(this.dataDir, { recursive: true })
  }

  private matchDir(matchId: string): string {
    const safeId = matchId.replace(/[^A-Za-z0-9._-]/g, '_')
    return join(this.dataDir, 'matches', safeId)
  }

  private eventsPath(matchId: string): string {
    return join(this.matchDir(matchId), 'events.jsonl')
  }

  private auditPath(matchId: string): string {
    return join(this.matchDir(matchId), 'audit.jsonl')
  }

  private snapshotPath(matchId: string): string {
    return join(this.matchDir(matchId), 'snapshot.json')
  }

  ensureMatchDir(matchId: string): string {
    const dir = this.matchDir(matchId)
    mkdirSync(dir, { recursive: true })
    return dir
  }

  // design: avalon#vr.e8-refresh
  appendEvents(matchId: string, events: readonly GameEvent[]): void {
    if (events.length === 0) return
    this.ensureMatchDir(matchId)
    const lines = events
      .map((ev) => redactSecretsInText(JSON.stringify(ev), this.secrets))
      .join('\n')
    appendFileSync(this.eventsPath(matchId), `${lines}\n`, 'utf8')
  }

  // design: avalon#r.observability
  appendAudit(matchId: string, entry: AuditEntry): void {
    this.ensureMatchDir(matchId)
    const line = redactSecretsInText(JSON.stringify(entry), this.secrets)
    appendFileSync(this.auditPath(matchId), `${line}\n`, 'utf8')
  }

  // design: avalon#vr.e8-refresh
  saveSnapshot<TState>(snapshot: PersistedMatchSnapshot<TState>): void {
    const dir = this.ensureMatchDir(snapshot.matchId)
    const target = this.snapshotPath(snapshot.matchId)
    const tmp = join(dir, `.snapshot.${process.pid}.${Date.now()}.tmp`)
    const payload = redactSecretsInText(JSON.stringify(snapshot, null, 2), this.secrets)
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, target)
  }

  loadMatch<TState>(matchId: string): {
    snapshot: PersistedMatchSnapshot<TState> | null
    events: GameEvent[]
    audits: AuditEntry[]
  } {
    const snapPath = this.snapshotPath(matchId)
    const snapshot = existsSync(snapPath)
      ? (JSON.parse(readFileSync(snapPath, 'utf8')) as PersistedMatchSnapshot<TState>)
      : null

    const evPath = this.eventsPath(matchId)
    const events: GameEvent[] = existsSync(evPath)
      ? readFileSync(evPath, 'utf8')
          .split('\n')
          .filter((l) => l.trim().length > 0)
          .map((l) => JSON.parse(l) as GameEvent)
      : []

    const audPath = this.auditPath(matchId)
    const audits: AuditEntry[] = existsSync(audPath)
      ? readFileSync(audPath, 'utf8')
          .split('\n')
          .filter((l) => l.trim().length > 0)
          .map((l) => JSON.parse(l) as AuditEntry)
      : []

    return { snapshot, events, audits }
  }
}
