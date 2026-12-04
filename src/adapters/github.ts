import { createRequire } from 'node:module'
import type { CISecretStore } from '../types.js'
import { pathSegment } from './path-segment.js'

const require = createRequire(import.meta.url)
const sodium = require('libsodium-wrappers')

const GITHUB_API = 'https://api.github.com'

/**
 * Repository secrets and their fingerprint variables live under
 * /repos/{owner}/{repo}/actions/. With a GitHub environment named, both move
 * to /repos/{owner}/{repo}/environments/{environment}/, and nothing is
 * written at repository level. The environment must already exist: it is
 * looked up first and never created, since its branch rules and reviewers are
 * the repository owner's to set.
 *
 * Every identifier is one encoded path segment (see `pathSegment`), and all
 * of a call's segments are built before its first request, so a name that
 * cannot be one sends nothing.
 */
export class GitHubCISecretStore implements CISecretStore {
  private knownEnvironments = new Set<string>()

  constructor(private token: string) {}

  private async base(owner: string, repo: string, environment?: string): Promise<string> {
    const repository = `${GITHUB_API}/repos/${pathSegment(owner, 'GitHub owner')}/${pathSegment(repo, 'GitHub repository')}`
    if (environment === undefined) return `${repository}/actions`
    const url = `${repository}/environments/${pathSegment(environment, 'GitHub environment')}`
    const key = `${owner}/${repo}\n${environment}`
    if (!this.knownEnvironments.has(key)) {
      const res = await this.requestRaw(url, 'GET')
      if (res.status === 404) {
        throw new Error(`GitHub environment "${environment}" not found in ${owner}/${repo}: create it (with its branch rules and reviewers) before syncing to it; environment-manager never creates one`)
      }
      if (!res.ok) {
        const parsed = await res.json().catch(() => ({}))
        throw new Error(`GitHub API ${res.status} for environment "${environment}" in ${owner}/${repo}: ${(parsed as any).message ?? 'unknown error'}`)
      }
      this.knownEnvironments.add(key)
    }
    return url
  }

  private headers() {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    }
  }

  private async requestRaw(url: string, method: string, body?: unknown): Promise<Response> {
    return fetch(url, {
      method,
      headers: this.headers(),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  }

  private async request(url: string, method: string, body?: unknown): Promise<Response> {
    const res = await this.requestRaw(url, method, body)
    if (!res.ok) {
      const parsed = await res.json().catch(() => ({}))
      throw new Error(`GitHub API ${res.status}: ${(parsed as any).message ?? 'unknown error'}`)
    }
    return res
  }

  async upsertSecret(owner: string, repo: string, secretName: string, value: string, environment?: string): Promise<void> {
    const secret = pathSegment(secretName, 'GitHub secret name')
    const base = await this.base(owner, repo, environment)
    const keyRes = await this.request(`${base}/secrets/public-key`, 'GET')
    const { key, key_id } = await keyRes.json()

    await sodium.ready
    const publicKey = sodium.from_base64(key, sodium.base64_variants.ORIGINAL)
    const msg = sodium.from_string(value.trim())
    const encrypted = sodium.crypto_box_seal(msg, publicKey)
    const encryptedValue = sodium.to_base64(encrypted, sodium.base64_variants.ORIGINAL)

    await this.request(
      `${base}/secrets/${secret}`,
      'PUT',
      { encrypted_value: encryptedValue, key_id },
    )
  }

  async upsertFingerprint(owner: string, repo: string, secretName: string, fingerprint: string, environment?: string): Promise<void> {
    const varName = `${secretName}__FINGERPRINT`
    const variable = pathSegment(varName, 'GitHub variable name')
    const base = await this.base(owner, repo, environment)
    const patchRes = await this.requestRaw(
      `${base}/variables/${variable}`,
      'PATCH',
      { value: fingerprint },
    )

    if (patchRes.ok) return

    if (patchRes.status === 404) {
      await this.request(
        `${base}/variables`,
        'POST',
        { name: varName, value: fingerprint },
      )
      return
    }

    const parsed = await patchRes.json().catch(() => ({}))
    throw new Error(`GitHub API ${patchRes.status}: ${(parsed as any).message ?? 'unknown error'}`)
  }

  async getFingerprint(owner: string, repo: string, secretName: string, environment?: string): Promise<string | null> {
    const varName = `${secretName}__FINGERPRINT`
    const variable = pathSegment(varName, 'GitHub variable name')
    const base = await this.base(owner, repo, environment)
    const res = await this.requestRaw(
      `${base}/variables/${variable}`,
      'GET',
    )

    if (res.status === 404) return null

    if (!res.ok) {
      const parsed = await res.json().catch(() => ({}))
      throw new Error(`GitHub API ${res.status}: ${(parsed as any).message ?? 'unknown error'}`)
    }

    const data = await res.json()
    return (data as any).value
  }
}
