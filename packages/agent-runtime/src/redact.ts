/**
 * Credential redaction for everything this package writes or throws.
 *
 * The runtime only stores credential *references* in configuration, but a
 * gateway may echo the key back in an error payload or a provider may include
 * it in a URL. Every audit line and every error surfaced to the caller passes
 * through this redactor first (design `inv.no-secret-log`).
 *
 * @module @avalon/agent-runtime/redact
 */

// design: avalon#inv.no-secret-log

/** Placeholder written instead of a matched credential. */
export const REDACTED = '***REDACTED***'

/** Shortest secret worth scanning for; shorter values would produce false positives. */
const MIN_SECRET_LENGTH = 6

/** Holds resolved credential values and replaces them in strings and JSON-like values. */
export class Redactor {
  private readonly secrets: string[] = []

  constructor(secrets: Iterable<string> = []) {
    for (const secret of secrets) this.add(secret)
  }

  /** Register one secret; duplicates, empties and very short values are ignored. */
  add(secret: string | undefined): void {
    if (typeof secret !== 'string') return
    if (secret.length < MIN_SECRET_LENGTH) return
    if (!this.secrets.includes(secret)) this.secrets.push(secret)
  }

  /** True when any registered secret appears in the supplied text. */
  contains(text: string): boolean {
    return this.secrets.some((secret) => text.includes(secret))
  }

  /** Replace every registered secret in a string. */
  redactText(text: string): string {
    let out = text
    for (const secret of this.secrets) {
      if (out.includes(secret)) out = out.split(secret).join(REDACTED)
    }
    return out
  }

  /** Deep-redact plain objects, arrays and strings; other values pass through unchanged. */
  redactValue<T>(value: T): T {
    if (typeof value === 'string') return this.redactText(value) as unknown as T
    if (Array.isArray(value)) return value.map((item) => this.redactValue(item)) as unknown as T
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        out[key] = this.redactValue(item)
      }
      return out as unknown as T
    }
    return value
  }
}

/** Convenience for one-off redaction. */
export function redactSecrets(text: string, secrets: Iterable<string>): string {
  return new Redactor(secrets).redactText(text)
}
