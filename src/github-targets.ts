import type { SecretRotationConfig } from './types.js'

/** Where one secret goes in GitHub: a repository, or one of its environments. */
export interface GitHubTarget {
  owner: string
  repo: string
  secretName: string
  githubEnvironment?: string
}

export function getGitHubTargets(secret: SecretRotationConfig): GitHubTarget[] {
  const targets: GitHubTarget[] = []

  if (secret.github) {
    for (const gh of secret.github) {
      targets.push({
        owner: gh.owner,
        repo: gh.repo,
        secretName: gh.secretName,
        ...(gh.githubEnvironment !== undefined ? { githubEnvironment: gh.githubEnvironment } : {}),
      })
    }
  }

  if (secret.type === 'op-service-account' && secret.opServiceAccount) {
    const [owner, repo] = secret.opServiceAccount.githubRepo.split('/')
    targets.push({ owner, repo, secretName: secret.opServiceAccount.githubSecretName })
  }

  return targets
}

/**
 * The trailing environment argument for a CISecretStore call: present only for
 * an environment target, so a repository target's calls are exactly as before.
 */
export function environmentArg(target: GitHubTarget): [] | [string] {
  return target.githubEnvironment !== undefined ? [target.githubEnvironment] : []
}

/** "my-org/my-app", or "my-org/my-app [production-deploy]" for an environment target. */
export function describeTarget(repo: string, githubEnvironment?: string): string {
  return githubEnvironment !== undefined ? `${repo} [${githubEnvironment}]` : repo
}
