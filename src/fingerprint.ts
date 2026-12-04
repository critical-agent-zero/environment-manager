import { createHash, createHmac } from 'node:crypto'

/** Starts a fingerprint made without a key. */
const FP_PREFIX = 'fp:'

/** Starts a fingerprint made with `fingerprintKey`. `fp:` is not a prefix of it, so the two never compare equal. */
const KEYED_PREFIX = 'fp2:'

/** `fp:` and the first 16 hex characters of the value's SHA-256: what there is without `fingerprintKey`. */
export function computeFingerprint(value: string): string {
  const hash = createHash('sha256').update(value).digest('hex').slice(0, 16)
  return `${FP_PREFIX}${hash}`
}

/** Where in GitHub a fingerprinted secret is: a repository, or one of its environments. */
export interface FingerprintTarget {
  owner: string
  repo: string
  secretName: string
  githubEnvironment?: string
}

/**
 * `fp2:` and the hex HMAC-SHA-256, under `key`, of the target and the value.
 *
 * What is signed is the JSON text of the list [owner, repo, GitHub
 * environment or null, secret name, value]. JSON quotes each part, so two
 * different lists never give the same text, and a repository target (null)
 * is no environment target. The target is part of it because a key alone
 * would still give equal fingerprints to equal values. The names are taken
 * as rotation.yaml writes them.
 */
export function computeKeyedFingerprint(key: string, target: FingerprintTarget, value: string): string {
  const message = JSON.stringify([target.owner, target.repo, target.githubEnvironment ?? null, target.secretName, value])
  return `${KEYED_PREFIX}${createHmac('sha256', key).update(message).digest('hex')}`
}

/** The fingerprint a run compares and writes: keyed when it has a key, and as it always was without one. */
export function fingerprintFor(key: string | undefined, target: FingerprintTarget, value: string): string {
  return key === undefined ? computeFingerprint(value) : computeKeyedFingerprint(key, target, value)
}

/** Whether a stored fingerprint was made without a key. */
export function isUnkeyedFingerprint(fingerprint: string): boolean {
  return fingerprint.startsWith(FP_PREFIX)
}

export function extractFingerprint(comment: string | undefined): string | null {
  if (!comment || !comment.startsWith(FP_PREFIX)) return null
  return comment
}
