/**
 * Small file helpers for local web state. Everything under the data directory
 * is owner-only (0600/0700) because it sits next to the protected credential
 * store (design `inv.no-secret-log`).
 *
 * @module @avalon/web/storage
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Owner-only directory mode. */
export const PRIVATE_DIR_MODE = 0o700

/** Owner-only file mode. */
export const PRIVATE_FILE_MODE = 0o600

/** Create a directory (recursively) with owner-only permissions. */
export function ensurePrivateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: PRIVATE_DIR_MODE })
  try {
    chmodSync(path, PRIVATE_DIR_MODE)
  } catch {
    // Best effort: an existing directory owned by another policy keeps its mode.
  }
  return path
}

/** Atomic JSON write with owner-only permissions. */
export function writeJsonAtomic(path: string, value: unknown): void {
  ensurePrivateDir(dirname(path))
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: PRIVATE_FILE_MODE })
  chmodSync(temp, PRIVATE_FILE_MODE)
  renameSync(temp, path)
}

/** Read JSON, returning `undefined` when the file is absent. */
export function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

/** File mode of a path, for isolation diagnostics. */
export function fileMode(path: string): string {
  return (statSync(path).mode & 0o777).toString(8)
}

/** Join a data directory and a relative filename. */
export function under(root: string, name: string): string {
  return join(root, name)
}
