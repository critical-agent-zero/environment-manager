import { formatGitHubReconcile, formatGitHubVerification } from './print-github.js'
import type { GitHubFingerprintOptions } from './fingerprint-key.js'
import { reconcileGitHubSecrets } from './reconcile-github.js'
import type { CISecretStore, SecretRotationConfig } from './types.js'
import { verifyGitHubSecrets } from './verify-github.js'

/**
 * sync's GitHub part: --apply writes what drifted, the preview reports it.
 * Prints each target's line through `print`, and answers whether any target
 * failed (a missing environment, a token without access): sync then exits 1,
 * in preview and --apply alike, so a scripted sync never "succeeds" without
 * writing. A preview's mismatch is not a failure: showing it is the preview's job.
 * Nor is a fingerprint in the old format, which `fingerprintKey` makes of
 * every fingerprint written before it.
 */
export async function syncGitHub(
  secrets: SecretRotationConfig[],
  env: string,
  ciSecrets: CISecretStore,
  apply: boolean,
  print: (line: string) => void = console.log,
  options: GitHubFingerprintOptions = {},
): Promise<boolean> {
  const results = apply
    ? await reconcileGitHubSecrets(secrets, env, ciSecrets, undefined, options)
    : await verifyGitHubSecrets(secrets, env, ciSecrets, options)
  const lines = apply
    ? formatGitHubReconcile(results as Awaited<ReturnType<typeof reconcileGitHubSecrets>>)
    : formatGitHubVerification(results as Awaited<ReturnType<typeof verifyGitHubSecrets>>)
  for (const line of lines) print(line)
  return results.some((r) => r.status === 'error')
}
