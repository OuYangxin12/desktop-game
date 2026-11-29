/**
 * Explicit child environment construction (design `c.dsh-isolation`,
 * `inv.no-host-dsh`).
 *
 * The runtime never spreads `process.env` into the DSH child. The child gets
 * exactly this set: a minimal PATH anchored on the pinned Node 24.22.3 bin
 * directory, an isolated HOME and TMPDIR inside the project state directory,
 * the session-config path, the credential references the active profiles need,
 * and whatever non-secret entries the caller allowlisted explicitly.
 *
 * @module @avalon/agent-runtime/env
 */

// design: avalon#inv.no-host-dsh

/** Environment variable naming the per-role session config file read by the child plugin. */
export const SESSION_CONFIG_ENV = 'AVALON_RUNTIME_SESSION_CONFIG'

/** Fallback PATH directories appended after the pinned Node bin directory. */
const DEFAULT_PATH_DIRS = ['/usr/local/bin', '/usr/bin', '/bin']

/** Base keys every child environment carries. */
export const BASE_CHILD_ENV_KEYS: readonly string[] = ['PATH', 'HOME', 'TMPDIR', 'LANG', SESSION_CONFIG_ENV]

/**
 * Keys the SDK launcher adds on its own when it spawns a source-checkout child:
 * `DSH_HOME` (always pointing at the `dshHome` option) and `TSX_TSCONFIG_PATH`
 * (the harness tsconfig that makes `@deepseek-ai/*` source imports resolvable).
 * Their values are still audited, but the caller does not construct them.
 */
export const SDK_MANAGED_CHILD_ENV_KEYS: readonly string[] = ['DSH_HOME', 'TSX_TSCONFIG_PATH']

/** Inputs for one child environment. */
export interface ChildEnvSpec {
  /** Directory holding the pinned `node` binary. */
  nodeBinDir: string
  /** Isolated HOME; must not be the host home. */
  isolatedHome: string
  /** Isolated TMPDIR. */
  tempDir: string
  /** Path of the generated per-role session config. */
  sessionConfigPath: string
  /** Credential values keyed by their reference (which doubles as the env var name). */
  credentialEnv: ReadonlyMap<string, string>
  /** Additional explicitly allowlisted non-secret entries. */
  extraEnv?: Record<string, string>
}

/**
 * Build the complete child environment.
 * @param spec - resolved runtime paths and credentials.
 * @returns a fresh env object, never derived from `process.env`.
 */
export function buildChildEnv(spec: ChildEnvSpec): Record<string, string> {
  const env: Record<string, string> = {
    PATH: [spec.nodeBinDir, ...DEFAULT_PATH_DIRS].join(':'),
    HOME: spec.isolatedHome,
    TMPDIR: spec.tempDir,
    LANG: 'C.UTF-8',
    [SESSION_CONFIG_ENV]: spec.sessionConfigPath,
  }
  for (const [ref, secret] of spec.credentialEnv) env[ref] = secret
  for (const [key, value] of Object.entries(spec.extraEnv ?? {})) env[key] = value
  return env
}

/**
 * Keys a compliant child environment is allowed to contain.
 * @param credentialRefs - distinct credential references in use.
 * @param extraEnv - explicitly allowlisted extras.
 */
export function expectedChildEnvKeys(
  credentialRefs: readonly string[],
  extraEnv: Record<string, string> = {},
): Set<string> {
  return new Set([...BASE_CHILD_ENV_KEYS, ...SDK_MANAGED_CHILD_ENV_KEYS, ...credentialRefs, ...Object.keys(extraEnv)])
}

/**
 * Report environment keys beyond the allowlist. Used by tests and by startup
 * diagnostics to prove that no host variable rode along.
 * @param actualKeys - keys observed in the child process.
 * @param credentialRefs - distinct credential references in use.
 * @param extraEnv - explicitly allowlisted extras.
 */
export function unexpectedChildEnvKeys(
  actualKeys: readonly string[],
  credentialRefs: readonly string[],
  extraEnv: Record<string, string> = {},
): string[] {
  const expected = expectedChildEnvKeys(credentialRefs, extraEnv)
  return actualKeys.filter((key) => !expected.has(key))
}
