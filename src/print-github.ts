import { describeTarget } from './github-targets.js'
import type { GitHubReconcileResult } from './reconcile-github.js'
import type { GitHubSecretVerification } from './types.js'

/** verify's and sync preview's lines, grouped by repository (and GitHub environment). */
export function formatGitHubVerification(results: GitHubSecretVerification[]): string[] {
  const lines: string[] = []
  const groups = new Map<string, GitHubSecretVerification[]>()
  for (const r of results) {
    const key = describeTarget(r.repo, r.githubEnvironment)
    const list = groups.get(key) ?? []
    list.push(r)
    groups.set(key, list)
  }

  for (const [where, secrets] of groups) {
    lines.push(`GitHub Secrets (${where}):`)
    for (const s of secrets) {
      if (s.status === 'ok') {
        lines.push(`  ${s.secretName}: OK`)
      } else if (s.status === 'unverified') {
        lines.push(`  ${s.secretName}: UNVERIFIED (no fingerprint variable)`)
      } else if (s.status === 'error') {
        lines.push(`  ${s.secretName}: ERROR (${s.error})`)
      } else if (s.status === 'old-format') {
        lines.push(`  ${s.secretName}: OLD FORMAT (its fingerprint was made without fingerprintKey; sync --apply rewrites the secret and its fingerprint)`)
      } else {
        lines.push(`  ${s.secretName}: MISMATCH (op: ${s.opFingerprint} github: ${s.githubFingerprint})`)
      }
    }
    lines.push('')
  }
  return lines
}

/** sync --apply's and rotate's lines. */
export function formatGitHubReconcile(results: GitHubReconcileResult[]): string[] {
  if (results.length === 0) return []
  const lines = ['', 'GitHub Secret Reconciliation:']
  for (const r of results) {
    const icon = r.status === 'ok' ? '=' : r.status === 'updated' ? '+' : 'x'
    const label = `  ${icon} ${r.secretName} (${describeTarget(r.repo, r.githubEnvironment)})`
    if (r.status === 'ok') {
      lines.push(`${label}: in sync`)
    } else if (r.status === 'updated') {
      lines.push(`${label}: updated`)
    } else {
      lines.push(`${label}: ${r.status} — ${r.error}`)
    }
  }
  lines.push('')
  return lines
}
