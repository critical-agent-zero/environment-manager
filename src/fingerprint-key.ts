import type { RotationConfig, SecretStore } from './types.js'

/** Answers with the key of this run's fingerprints. See `fingerprintKeyReader`. */
export type FingerprintKeyReader = () => Promise<string>

/** What `sync`, `verify` and the push after a rotation are told about fingerprints. */
export interface GitHubFingerprintOptions {
  /**
   * From `fingerprintKeyReader`, when rotation.yaml has `fingerprintKey`:
   * fingerprints are then keyed and bound to their target. It is called only
   * once there is a GitHub target to check, and what it throws is not caught:
   * without the key nothing is compared or written.
   */
  fingerprintKey?: FingerprintKeyReader
}

/**
 * How a run gets the key that `fingerprintKey` in rotation.yaml refers to.
 *
 * Undefined when rotation.yaml has no `fingerprintKey`: fingerprints are then
 * made without a key, as before. Otherwise a function that reads the
 * reference from 1Password the first time it is called and gives every later
 * call the same outcome, so the key is read at most once, and not at all by
 * a run that checks no GitHub target.
 *
 * The function rejects, naming `fingerprintKey`, when the reference cannot
 * be read or its field is empty. A run that has it can therefore not fall
 * back to an unkeyed fingerprint: it either has the key or stops.
 */
export function fingerprintKeyReader(
  config: Pick<RotationConfig, 'fingerprintKey'>,
  secrets: SecretStore,
): FingerprintKeyReader | undefined {
  const reference = config.fingerprintKey
  if (reference === undefined) return undefined
  let key: Promise<string> | undefined
  return () => (key ??= readFingerprintKey(reference, secrets))
}

async function readFingerprintKey(reference: string, secrets: SecretStore): Promise<string> {
  // Validation refuses such a rotation.yaml; this covers a caller that skipped
  // it, for whom the text in the file would otherwise become the key.
  if (typeof reference !== 'string' || !reference.startsWith('op://')) {
    throw new Error('fingerprintKey must be an op:// reference, not a literal value')
  }
  let key: string
  try {
    key = await secrets.resolve(reference)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(
      `Failed to read fingerprintKey: ${msg}\n`
      + 'Hint: Run `op signin`, and check that this account can read the item. No fingerprint is made without the key.',
    )
  }
  if (!key) {
    // JSON quoting keeps a control character in the reference out of the terminal.
    throw new Error(`fingerprintKey: the field ${JSON.stringify(reference)} is empty. Store a long random value there. No fingerprint is made without the key.`)
  }
  return key
}
