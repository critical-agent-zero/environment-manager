import { execFileSync } from 'node:child_process'

function ghAuthToken(): string {
  return execFileSync('gh', ['auth', 'token'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] })
}

/**
 * The GitHub token for the Actions secrets API: the GITHUB_TOKEN of
 * `credentials` when it has one, otherwise the local `gh` CLI login.
 *
 * The CLI passes what `resolveToolEnv` returned: GITHUB_TOKEN from the
 * environment (CI) or else from rotation.yaml's `toolEnv`. Without an
 * argument, the environment alone is read.
 */
export function resolveGitHubToken(
  credentials: { GITHUB_TOKEN?: string | undefined } = process.env,
  readGhToken: () => string = ghAuthToken,
): string | undefined {
  if (credentials.GITHUB_TOKEN) return credentials.GITHUB_TOKEN
  try {
    return readGhToken().trim() || undefined
  } catch {
    return undefined
  }
}
