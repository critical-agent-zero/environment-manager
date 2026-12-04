import type { SecretRotationConfig } from './types.js'

/** Where one secret goes in GitHub: a repository, or one of its environments. */
export interface GitHubTarget {
  owner: string
  repo: string
  secretName: string
  githubEnvironment?: string
}

/**
 * Every place in GitHub a secret is written to: its `github` targets, then,
 * for an op-service-account entry, the target its `opServiceAccount` block
 * names with `githubRepo` and `githubSecretName`. That one is left out when
 * the block names neither, and carries the block's `githubEnvironment`.
 */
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

  // Validation refuses half a pair; a caller that skipped it gets no target here.
  const account = secret.type === 'op-service-account' ? secret.opServiceAccount : undefined
  if (account?.githubRepo && account.githubSecretName) {
    const [owner, repo] = account.githubRepo.split('/')
    targets.push({
      owner,
      repo,
      secretName: account.githubSecretName,
      // Kept whatever it is: an environment that cannot be one is refused by
      // the adapter, and never becomes a repository secret.
      ...(account.githubEnvironment !== undefined ? { githubEnvironment: account.githubEnvironment } : {}),
    })
  }

  return targets
}

/**
 * Whether `sync`, `verify` or the push after a rotation would check a GitHub
 * target for one of `secrets` in `env`: a secret that lists the environment,
 * has a value in 1Password and somewhere in GitHub to put it.
 */
export function checksGitHubTargets(secrets: SecretRotationConfig[], env: string): boolean {
  return secrets.some((secret) => secret.environments.includes(env) && Boolean(secret.onePassword) && getGitHubTargets(secret).length > 0)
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
