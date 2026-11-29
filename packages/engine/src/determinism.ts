/**
 * Deterministic PRNG/hash utilities and code-point safe speech truncation.
 */

import { createHash } from 'node:crypto'

/**
 * Computes a deterministic 32-bit unsigned integer from (seed, stepSeq, salt).
 */
// design: avalon#vr.e1-proposal
export function hashSeedStep(seed: string, stepSeq: number, salt = ''): number {
  const digest = createHash('sha256').update(`${seed}::${stepSeq}::${salt}`).digest()
  return digest.readUInt32BE(0)
}

/**
 * Deterministically picks one element from a non-empty array using (seed, stepSeq).
 */
// design: avalon#vr.e1-proposal
export function deterministicPick<T>(items: readonly T[], seed: string, stepSeq: number, salt = ''): T {
  if (items.length === 0) {
    throw new Error('deterministicPick requires a non-empty list')
  }
  const idx = hashSeedStep(seed, stepSeq, salt) % items.length
  const picked = items[idx]
  if (picked === undefined) {
    throw new Error('deterministicPick index out of bounds')
  }
  return picked
}

/**
 * Hard-truncates public speech by Unicode code points (default 300 chars).
 */
// design: avalon#vr.e6-length-leak
export function truncatePublicSpeech(
  text: string | undefined,
  maxChars = 300,
): { text: string; truncated: boolean } {
  if (!text) return { text: '', truncated: false }
  const chars = Array.from(text)
  if (chars.length <= maxChars) {
    return { text, truncated: false }
  }
  return {
    text: chars.slice(0, maxChars).join(''),
    truncated: true,
  }
}
