/**
 * Small async/version helpers shared by the runtime.
 * @module @avalon/agent-runtime/util
 */

import { AgentRuntimeError } from './errors.ts'

/** Resolve after `ms` milliseconds. */
export function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Bound one promise with a timeout.
 * @param promise - work to bound.
 * @param ms - timeout in milliseconds.
 * @param onTimeout - error factory, so callers control the code and message.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => AgentRuntimeError,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Parse `v24.22.3` style versions into numeric parts. */
export function parseNodeVersion(version: string): [number, number, number] {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!match) return [0, 0, 0]
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** Compare two semver triples; negative when `a < b`. */
export function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let index = 0; index < 3; index++) {
    const left = a[index] as number
    const right = b[index] as number
    if (left !== right) return left - right
  }
  return 0
}

/**
 * Whether the running Node can host the isolated DSH child: `^24.22.3 || >=26.13.1`
 * (upstream `engines.node`).
 */
export function isSupportedNodeVersion(version: string): boolean {
  const current = parseNodeVersion(version)
  if (current[0] === 24) return compareVersions(current, [24, 22, 3]) >= 0
  if (current[0] > 26) return true
  if (current[0] === 26) return compareVersions(current, [26, 13, 1]) >= 0
  return false
}
