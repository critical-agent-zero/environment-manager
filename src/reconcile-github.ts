import { computeFingerprint } from './fingerprint.js'
import { resolveOpField, readOpItemField } from './op-field.js'
import { environmentArg, getGitHubTargets } from './github-targets.js'
import type {
  CISecretStore,
  SecretRotationConfig,
} from './types.js'

export interface GitHubReconcileResult {
  secretName: string
  repo: string
  /** The GitHub environment written to, when it is not the repository itself. */
  githubEnvironment?: string
  status: 'ok' | 'updated' | 'error'
  error?: string
}

export type SecretReader = (itemId: string, field: string) => Promise<string>

export const defaultReadOpField = readOpItemField


export async function reconcileGitHubSecrets(
  secrets: SecretRotationConfig[],
  env: string,
  ciSecrets: CISecretStore,
  readSecret: SecretReader = defaultReadOpField,
): Promise<GitHubReconcileResult[]> {
  const results: GitHubReconcileResult[] = []

  for (const secret of secrets) {
    if (!secret.environments.includes(env)) continue
    if (!secret.onePassword) continue

    const targets = getGitHubTargets(secret)
    if (targets.length === 0) continue

    let opValue: string
    try {
      const opField = resolveOpField(secret.onePassword.field, env)
      opValue = await readSecret(secret.onePassword.itemId, opField)
    } catch (err) {
      for (const target of targets) {
        results.push({
          secretName: target.secretName,
          repo: `${target.owner}/${target.repo}`,
          ...(target.githubEnvironment !== undefined ? { githubEnvironment: target.githubEnvironment } : {}),
          status: 'error',
          error: `failed to resolve 1Password value: ${err}`,
        })
      }
      continue
    }

    const opFp = computeFingerprint(opValue)

    for (const target of targets) {
      try {
        const env = environmentArg(target)
        const ghFp = await ciSecrets.getFingerprint(target.owner, target.repo, target.secretName, ...env)

        if (ghFp === opFp) {
          results.push({
            secretName: target.secretName,
            repo: `${target.owner}/${target.repo}`,
          ...(target.githubEnvironment !== undefined ? { githubEnvironment: target.githubEnvironment } : {}),
            status: 'ok',
          })
        } else {
          await ciSecrets.upsertSecret(target.owner, target.repo, target.secretName, opValue, ...env)
          await ciSecrets.upsertFingerprint(target.owner, target.repo, target.secretName, opFp, ...env)
          results.push({
            secretName: target.secretName,
            repo: `${target.owner}/${target.repo}`,
          ...(target.githubEnvironment !== undefined ? { githubEnvironment: target.githubEnvironment } : {}),
            status: 'updated',
          })
        }
      } catch (err) {
        results.push({
          secretName: target.secretName,
          repo: `${target.owner}/${target.repo}`,
          ...(target.githubEnvironment !== undefined ? { githubEnvironment: target.githubEnvironment } : {}),
          status: 'error',
          error: `GitHub operation failed: ${err}`,
        })
      }
    }
  }

  return results
}
