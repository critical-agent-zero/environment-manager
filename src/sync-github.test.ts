import { describe, it, expect, vi } from 'vitest'
import type { CISecretStore, SecretRotationConfig } from './types.js'
import { computeFingerprint } from './fingerprint.js'

vi.mock('./op-field.js', async () => {
  const actual = await vi.importActual<typeof import('./op-field.js')>('./op-field.js')
  return { ...actual, readOpItemField: vi.fn(async () => 'v1') }
})

const { syncGitHub } = await import('./sync-github.js')

const secrets: SecretRotationConfig[] = [{
  name: 'storage-write-key',
  type: 'external',
  onePassword: { itemId: 'Storage write key', field: 'secret_access_key' },
  github: [
    { owner: 'my-org', repo: 'my-app', secretName: 'STORAGE_KEY' },
    { owner: 'my-org', repo: 'my-app', githubEnvironment: 'missing-env', secretName: 'STORAGE_KEY' },
  ],
  environments: ['production'],
}]

function store(failing: string | null): CISecretStore {
  return {
    upsertSecret: vi.fn(),
    upsertFingerprint: vi.fn(),
    getFingerprint: vi.fn(async (_o: string, _r: string, _n: string, environment?: string) => {
      if (environment !== undefined && environment === failing) throw new Error(`GitHub environment "${environment}" not found in my-org/my-app`)
      return environment === undefined ? 'fp:stale' : computeFingerprint('v1')
    }),
  }
}

describe('syncGitHub: whether sync fails', () => {
  it.each([false, true])('fails when a target errors, in preview and --apply alike (apply: %s)', async (apply) => {
    const lines: string[] = []
    const failed = await syncGitHub(secrets, 'production', store('missing-env'), apply, (l) => lines.push(l))
    expect(failed).toBe(true)
    expect(lines.join('\n')).toMatch(/GitHub environment "missing-env" not found in my-org\/my-app/)
  })

  it('does not fail on a mismatch in preview, which is what preview shows, nor on a clean --apply', async () => {
    expect(await syncGitHub(secrets, 'production', store(null), false, () => {})).toBe(false)
    expect(await syncGitHub(secrets, 'production', store(null), true, () => {})).toBe(false)
  })
})
