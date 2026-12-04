import { fingerprintFor, isUnkeyedFingerprint } from './fingerprint.js'
import { resolveOpField, readOpItemField } from './op-field.js'
import { environmentArg, getGitHubTargets } from './github-targets.js'
import type { GitHubFingerprintOptions } from './fingerprint-key.js'
import type {
  CISecretStore,
  SecretRotationConfig,
  GitHubSecretVerification,
} from './types.js'

const readOpField = readOpItemField


export async function verifyGitHubSecrets(
  secrets: SecretRotationConfig[],
  env: string,
  ciSecrets: CISecretStore,
  options: GitHubFingerprintOptions = {},
): Promise<GitHubSecretVerification[]> {
  const results: GitHubSecretVerification[] = []

  for (const secret of secrets) {
    if (!secret.environments.includes(env)) continue
    if (!secret.onePassword) continue

    const targets = getGitHubTargets(secret)
    if (targets.length === 0) continue

    // Undefined without `fingerprintKey`; throws when the key cannot be read.
    const key = await options.fingerprintKey?.()

    const opField = resolveOpField(secret.onePassword.field, env)
    const opValue = await readOpField(secret.onePassword.itemId, opField)

    for (const target of targets) {
      const opFp = fingerprintFor(key, target, opValue)
      const where = {
        secretName: target.secretName,
        repo: `${target.owner}/${target.repo}`,
        ...(target.githubEnvironment !== undefined ? { githubEnvironment: target.githubEnvironment } : {}),
      }
      // One target's failure (a missing environment, a token without access
      // to it) is reported on that target; the others are still checked.
      let ghFp: string | null
      try {
        ghFp = await ciSecrets.getFingerprint(target.owner, target.repo, target.secretName, ...environmentArg(target))
      } catch (err) {
        results.push({ ...where, status: 'error', opFingerprint: opFp, error: err instanceof Error ? err.message : String(err) })
        continue
      }

      let status: GitHubSecretVerification['status']
      if (ghFp === null) {
        status = 'unverified'
      } else if (ghFp === opFp) {
        status = 'ok'
      } else if (key !== undefined && isUnkeyedFingerprint(ghFp)) {
        // Made before the key, or by a run without it: not evidence that the value differs.
        status = 'old-format'
      } else {
        status = 'mismatch'
      }

      results.push({
        ...where,
        status,
        opFingerprint: opFp,
        githubFingerprint: ghFp,
      })
    }
  }

  return results
}
