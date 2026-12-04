import { describe, it, expect, vi } from 'vitest'
import type { CISecretStore, SecretRotationConfig } from './types.js'
import { computeFingerprint, computeKeyedFingerprint } from './fingerprint.js'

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

describe('syncGitHub with fingerprintKey', () => {
  const KEY = 'a-long-random-fingerprint-key'
  const fingerprintKey = async () => KEY
  const target = { owner: 'my-org', repo: 'my-app', secretName: 'STORAGE_KEY' }
  const one: SecretRotationConfig[] = [{ ...secrets[0], github: [target] }]

  /** A store whose one variable holds `fingerprint`, and takes what is written to it. */
  function holding(fingerprint: string | null): CISecretStore & { held: () => string | null } {
    let held = fingerprint
    return {
      upsertSecret: vi.fn(),
      upsertFingerprint: vi.fn(async (_o: string, _r: string, _n: string, value: string) => { held = value }),
      getFingerprint: vi.fn(async () => held),
      held: () => held,
    }
  }

  it('a preview reports an fp: fingerprint as old format, not as a mismatch, writes nothing and does not fail', async () => {
    const lines: string[] = []
    const ciSecrets = holding(computeFingerprint('v1'))

    expect(await syncGitHub(one, 'production', ciSecrets, false, (l) => lines.push(l), { fingerprintKey })).toBe(false)

    expect(lines.join('\n')).toContain('STORAGE_KEY: OLD FORMAT')
    expect(lines.join('\n')).not.toContain('MISMATCH')
    expect(ciSecrets.upsertSecret).not.toHaveBeenCalled()
    expect(ciSecrets.upsertFingerprint).not.toHaveBeenCalled()
  })

  it('--apply rewrites it, and the next preview reports OK', async () => {
    const ciSecrets = holding(computeFingerprint('v1'))
    const applied: string[] = []

    expect(await syncGitHub(one, 'production', ciSecrets, true, (l) => applied.push(l), { fingerprintKey })).toBe(false)
    expect(applied.join('\n')).toContain('+ STORAGE_KEY (my-org/my-app): updated')
    expect(ciSecrets.upsertSecret).toHaveBeenCalledWith('my-org', 'my-app', 'STORAGE_KEY', 'v1')
    expect(ciSecrets.held()).toBe(computeKeyedFingerprint(KEY, target, 'v1'))

    const preview: string[] = []
    expect(await syncGitHub(one, 'production', ciSecrets, false, (l) => preview.push(l), { fingerprintKey })).toBe(false)
    expect(preview).toEqual(['GitHub Secrets (my-org/my-app):', '  STORAGE_KEY: OK', ''])
  })

  it('without a key, prints and writes what it always did', async () => {
    const ciSecrets = holding(null)
    const lines: string[] = []

    await syncGitHub(one, 'production', ciSecrets, true, (l) => lines.push(l))
    expect(ciSecrets.held()).toBe(computeFingerprint('v1'))
    await syncGitHub(one, 'production', ciSecrets, false, (l) => lines.push(l))

    expect(lines).toEqual([
      '', 'GitHub Secret Reconciliation:', '  + STORAGE_KEY (my-org/my-app): updated', '',
      'GitHub Secrets (my-org/my-app):', '  STORAGE_KEY: OK', '',
    ])
  })
})
