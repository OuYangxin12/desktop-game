/**
 * Append-only JSONL audit trail for the runtime layer (design `r.observability`,
 * `inv.no-secret-log`).
 *
 * Records state transitions, per-role routing, latency, token counts, retry
 * reasons and failures. Prompt text, model output and credential values are
 * never written; every record additionally passes through the redactor before
 * it reaches disk.
 *
 * @module @avalon/agent-runtime/audit
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Redactor } from './redact.ts'

/** One audit record: an event name plus typed fields. */
export interface AuditRecord {
  ts: string
  event: string
  [field: string]: unknown
}

/** JSONL audit writer. */
export class AuditLogger {
  private readonly path: string
  private readonly redactor: Redactor

  constructor(path: string, redactor: Redactor) {
    this.path = path
    this.redactor = redactor
    mkdirSync(dirname(path), { recursive: true })
  }

  /** Absolute log path (safe to show in diagnostics). */
  get filePath(): string {
    return this.path
  }

  /** Append one record. */
  write(event: string, fields: Record<string, unknown> = {}): void {
    const record = this.redactor.redactValue<AuditRecord>({
      ts: new Date().toISOString(),
      event,
      ...fields,
    })
    appendFileSync(this.path, `${JSON.stringify(record)}\n`, 'utf8')
  }
}
