/**
 * Credential resolution for the agent runtime (design `c.model-config`,
 * `inv.no-secret-log`).
 *
 * Two sources are supported, and no others:
 * 1. A protected local store: JSON `{ version: 1, refs: { REF: secret } }` with
 *    mode 0600. A store readable by group or others is refused, not silently
 *    trusted.
 * 2. Explicitly allowlisted environment variable names. The runtime never
 *    reads the host environment wholesale, so an unrelated host secret cannot
 *    ride into the child process.
 *
 * Configuration only ever names a reference (`apiKeyRef`); profiles, patches,
 * session config and audit records therefore stay free of secret values.
 *
 * @module @avalon/agent-runtime/credentials
 */

// design: avalon#inv.no-secret-log

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { AgentRuntimeError } from './errors.ts'

/** File mode required of the protected credential store. */
export const PROTECTED_STORE_FILE_MODE = 0o600

/** Directory mode used for the store's parent directory. */
export const PROTECTED_STORE_DIR_MODE = 0o700

/** Credential references must be POSIX identifiers so they can serve as env var names. */
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Store document version understood by this build. */
const STORE_VERSION = 1

interface StoreDocument {
  version?: unknown
  refs?: unknown
}

/** Normalized view of one credential source. */
export interface CredentialSnapshot {
  /** Reference-to-secret map actually resolvable right now. */
  values: ReadonlyMap<string, string>
  /** Reference names present in the protected store. */
  storeRefs: readonly string[]
  /** Allowlisted environment names that contributed a value. */
  envRefs: readonly string[]
}

/** Validate that one string can be used as a credential reference. */
export function isCredentialRef(value: unknown): value is string {
  return typeof value === 'string' && REF_PATTERN.test(value)
}

/**
 * Read and validate the protected store document.
 * @param path - absolute store path.
 * @returns reference map; empty when the file does not exist.
 */
export function readProtectedStore(path: string): Map<string, string> {
  if (!existsSync(path)) return new Map()
  const mode = statSync(path).mode & 0o777
  if ((mode & 0o077) !== 0) {
    throw new AgentRuntimeError(
      'ERR_CREDENTIAL_STORE_INSECURE',
      `credential store ${path} is accessible beyond the owning user (mode ${mode.toString(8)})`,
      {
        hint: `restrict it with: chmod 600 ${path}`,
        details: { path, mode: mode.toString(8), requiredMode: PROTECTED_STORE_FILE_MODE.toString(8) },
      },
    )
  }
  let document: StoreDocument
  try {
    document = JSON.parse(readFileSync(path, 'utf8')) as StoreDocument
  } catch (error) {
    throw new AgentRuntimeError('ERR_CREDENTIAL_STORE_INVALID', `credential store ${path} is not valid JSON`, {
      hint: 'rewrite the store as {"version":1,"refs":{"REF":"value"}}',
      details: { path },
      cause: error,
    })
  }
  if (document.version !== STORE_VERSION || typeof document.refs !== 'object' || document.refs === null) {
    throw new AgentRuntimeError('ERR_CREDENTIAL_STORE_INVALID', `credential store ${path} is not a version ${STORE_VERSION} document`, {
      hint: 'rewrite the store as {"version":1,"refs":{"REF":"value"}}',
      details: { path, version: document.version ?? null },
    })
  }
  const values = new Map<string, string>()
  for (const [ref, secret] of Object.entries(document.refs as Record<string, unknown>)) {
    if (!isCredentialRef(ref) || typeof secret !== 'string' || secret.length === 0) {
      throw new AgentRuntimeError('ERR_CREDENTIAL_STORE_INVALID', `credential store ${path} has an invalid entry`, {
        hint: 'references must be POSIX identifiers with a non-empty string value',
        details: { path, ref: isCredentialRef(ref) ? ref : null },
      })
    }
    values.set(ref, secret)
  }
  return values
}

/** Write the protected store atomically with mode 0600, creating its directory with mode 0700. */
export function writeProtectedStore(path: string, values: ReadonlyMap<string, string>): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: PROTECTED_STORE_DIR_MODE })
  try {
    chmodSync(dir, PROTECTED_STORE_DIR_MODE)
  } catch {
    // Best effort: an existing directory owned by another policy keeps its mode.
  }
  const document = { version: STORE_VERSION, refs: Object.fromEntries(values) }
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, { mode: PROTECTED_STORE_FILE_MODE })
  chmodSync(temp, PROTECTED_STORE_FILE_MODE)
  renameSync(temp, path)
}

/**
 * Resolves credential references against the protected store first and the
 * explicitly allowlisted environment second (mirrors the DSH store-precedence
 * rule and keeps a stored key authoritative).
 */
export class CredentialResolver {
  private readonly storePath?: string
  private readonly envAllowlist: readonly string[]
  private readonly env: NodeJS.ProcessEnv
  private storeValues = new Map<string, string>()

  constructor(options: { storePath?: string; envAllowlist?: string[]; env?: NodeJS.ProcessEnv } = {}) {
    this.storePath = options.storePath
    this.envAllowlist = [...(options.envAllowlist ?? [])]
    this.env = options.env ?? process.env
  }

  /** Load the protected store; throws on insecure permissions or a malformed document. */
  load(): void {
    this.storeValues = this.storePath === undefined ? new Map() : readProtectedStore(this.storePath)
  }

  /** Reference names present in the protected store. */
  get storeRefs(): readonly string[] {
    return [...this.storeValues.keys()]
  }

  /** Allowlisted environment names that currently hold a value. */
  get envRefs(): readonly string[] {
    return this.envAllowlist.filter((name) => (this.env[name] ?? '').length > 0)
  }

  /** Resolve one reference; `undefined` when neither source holds it. */
  resolve(ref: string): string | undefined {
    const stored = this.storeValues.get(ref)
    if (stored !== undefined) return stored
    if (this.envAllowlist.includes(ref)) {
      const fromEnv = this.env[ref]
      if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv
    }
    return undefined
  }

  /**
   * Resolve every reference a routing config needs.
   * @param refs - distinct credential references named by the active profiles.
   * @returns reference-to-secret map.
   */
  resolveAll(refs: readonly string[]): Map<string, string> {
    const missing = refs.filter((ref) => this.resolve(ref) === undefined)
    if (missing.length > 0) {
      throw new AgentRuntimeError('ERR_MODEL_CREDENTIAL_MISSING', `no credential value for: ${missing.join(', ')}`, {
        hint: this.storePath === undefined
          ? `add the name(s) to credentials.envAllowlist or configure credentials.storePath`
          : `store the value(s) in ${this.storePath} or add the name(s) to credentials.envAllowlist`,
        details: { missing, storePath: this.storePath ?? null, envAllowlist: [...this.envAllowlist] },
      })
    }
    const out = new Map<string, string>()
    for (const ref of refs) out.set(ref, this.resolve(ref) as string)
    return out
  }

  /** Store one credential in the protected file (used by the settings UI). */
  save(ref: string, secret: string): void {
    if (this.storePath === undefined) {
      throw new AgentRuntimeError('ERR_CREDENTIAL_STORE_INVALID', 'no protected credential store is configured', {
        hint: 'set credentials.storePath before saving a credential',
        details: {},
      })
    }
    if (!isCredentialRef(ref)) {
      throw new AgentRuntimeError('ERR_CREDENTIAL_STORE_INVALID', 'credential reference must be a POSIX identifier', {
        details: { ref: null },
      })
    }
    this.storeValues.set(ref, secret)
    writeProtectedStore(this.storePath, this.storeValues)
  }
}
