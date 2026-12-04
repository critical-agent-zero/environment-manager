import { describe, it, expect, vi } from 'vitest'
import { computeFingerprint, computeKeyedFingerprint } from './fingerprint.js'
import type { CISecretStore, SecretRotationConfig, GitHubSecretVerification } from './types.js'

function mockCiSecrets(fingerprints: Record<string, string | null> = {}): CISecretStore {
  return {
    upsertSecret: vi.fn(),
    upsertFingerprint: vi.fn(),
    getFingerprint: vi.fn(async (_owner: string, _repo: string, secretName: string) => {
      const varName = secretName
      return fingerprints[varName] ?? null
    }),
  }
}

// Mock node:child_process for readOpField
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}))

vi.mock('node:util', async () => {
  const actual = await vi.importActual<typeof import('node:util')>('node:util')
  return {
    ...actual,
    promisify: vi.fn((fn: unknown) => fn),
  }
})

describe('verifyGitHubSecrets', () => {
  it('returns ok when fingerprints match', async () => {
    const { execFile } = await import('node:child_process')
    vi.mocked(execFile).mockImplementation(
      ((..._args: unknown[]) => Promise.resolve({ stdout: 'my-secret-value\n', stderr: '' })) as never,
    )

    const { verifyGitHubSecrets } = await import('./verify-github.js')

    const secrets: SecretRotationConfig[] = [{
      name: 'test-secret',
      type: 'random',
      onePassword: { itemId: 'op-1', field: 'token' },
      github: [{ owner: 'myorg', repo: 'myrepo', secretName: 'MY_SECRET' }],
      environments: ['production'],
    }]

    const fp = computeFingerprint('my-secret-value')
    const ciSecrets = mockCiSecrets({ MY_SECRET: fp })

    const results = await verifyGitHubSecrets(secrets, 'production', ciSecrets)

    expect(results).toEqual([{
      secretName: 'MY_SECRET',
      repo: 'myorg/myrepo',
      status: 'ok',
      opFingerprint: fp,
      githubFingerprint: fp,
    }])
  })

  it('returns mismatch when fingerprints differ', async () => {
    const { execFile } = await import('node:child_process')
    vi.mocked(execFile).mockImplementation(
      ((..._args: unknown[]) => Promise.resolve({ stdout: 'new-value\n', stderr: '' })) as never,
    )

    const { verifyGitHubSecrets } = await import('./verify-github.js')

    const secrets: SecretRotationConfig[] = [{
      name: 'test-secret',
      type: 'random',
      onePassword: { itemId: 'op-1', field: 'token' },
      github: [{ owner: 'myorg', repo: 'myrepo', secretName: 'MY_SECRET' }],
      environments: ['production'],
    }]

    const staleGhFp = computeFingerprint('old-value')
    const ciSecrets = mockCiSecrets({ MY_SECRET: staleGhFp })

    const results = await verifyGitHubSecrets(secrets, 'production', ciSecrets)

    expect(results).toEqual([{
      secretName: 'MY_SECRET',
      repo: 'myorg/myrepo',
      status: 'mismatch',
      opFingerprint: computeFingerprint('new-value'),
      githubFingerprint: staleGhFp,
    }])
  })

  it('returns unverified when no fingerprint variable exists', async () => {
    const { execFile } = await import('node:child_process')
    vi.mocked(execFile).mockImplementation(
      ((..._args: unknown[]) => Promise.resolve({ stdout: 'some-value\n', stderr: '' })) as never,
    )

    const { verifyGitHubSecrets } = await import('./verify-github.js')

    const secrets: SecretRotationConfig[] = [{
      name: 'test-secret',
      type: 'random',
      onePassword: { itemId: 'op-1', field: 'token' },
      github: [{ owner: 'myorg', repo: 'myrepo', secretName: 'MY_SECRET' }],
      environments: ['production'],
    }]

    const ciSecrets = mockCiSecrets({})

    const results = await verifyGitHubSecrets(secrets, 'production', ciSecrets)

    expect(results).toEqual([{
      secretName: 'MY_SECRET',
      repo: 'myorg/myrepo',
      status: 'unverified',
      opFingerprint: computeFingerprint('some-value'),
      githubFingerprint: null,
    }])
  })

  it('skips secrets without github mappings', async () => {
    const { verifyGitHubSecrets } = await import('./verify-github.js')

    const secrets: SecretRotationConfig[] = [{
      name: 'no-github',
      type: 'random',
      onePassword: { itemId: 'op-1', field: 'token' },
      environments: ['production'],
    }]

    const ciSecrets = mockCiSecrets({})
    const results = await verifyGitHubSecrets(secrets, 'production', ciSecrets)

    expect(results).toEqual([])
  })

  it('skips secrets without onePassword config', async () => {
    const { verifyGitHubSecrets } = await import('./verify-github.js')

    const secrets: SecretRotationConfig[] = [{
      name: 'no-op',
      type: 'random',
      github: [{ owner: 'myorg', repo: 'myrepo', secretName: 'MY_SECRET' }],
      environments: ['production'],
    }]

    const ciSecrets = mockCiSecrets({})
    const results = await verifyGitHubSecrets(secrets, 'production', ciSecrets)

    expect(results).toEqual([])
  })

  it('skips secrets not in the target environment', async () => {
    const { verifyGitHubSecrets } = await import('./verify-github.js')

    const secrets: SecretRotationConfig[] = [{
      name: 'prod-only',
      type: 'random',
      onePassword: { itemId: 'op-1', field: 'token' },
      github: [{ owner: 'myorg', repo: 'myrepo', secretName: 'MY_SECRET' }],
      environments: ['production'],
    }]

    const ciSecrets = mockCiSecrets({})
    const results = await verifyGitHubSecrets(secrets, 'preview', ciSecrets)

    expect(results).toEqual([])
  })

  it('handles op-service-account secrets using opServiceAccount config', async () => {
    const { execFile } = await import('node:child_process')
    vi.mocked(execFile).mockImplementation(
      ((..._args: unknown[]) => Promise.resolve({ stdout: 'ops_token_value\n', stderr: '' })) as never,
    )

    const { verifyGitHubSecrets } = await import('./verify-github.js')

    const secrets: SecretRotationConfig[] = [{
      name: 'op-sa',
      type: 'op-service-account',
      opServiceAccount: {
        accountName: 'test',
        vault: 'V',
        permissions: 'read_items',
        expiresIn: '90d',
        settingsLocalPath: '.claude/settings.local.json',
        githubSecretName: 'OP_SERVICE_ACCOUNT_TOKEN',
        githubRepo: 'acme/app',
      },
      onePassword: { itemId: 'op-1', field: 'op_token' },
      environments: ['production'],
    }]

    const fp = computeFingerprint('ops_token_value')
    const ciSecrets = mockCiSecrets({ OP_SERVICE_ACCOUNT_TOKEN: fp })

    const results = await verifyGitHubSecrets(secrets, 'production', ciSecrets)

    expect(results).toEqual([{
      secretName: 'OP_SERVICE_ACCOUNT_TOKEN',
      repo: 'acme/app',
      status: 'ok',
      opFingerprint: fp,
      githubFingerprint: fp,
    }])
  })

  describe('an op-service-account entry that chooses where its token goes', () => {
    const account = { accountName: 'my-app-automation', vault: 'My Vault', permissions: 'read_items', expiresIn: '90d' }
    const entry = (opServiceAccount: Partial<NonNullable<SecretRotationConfig['opServiceAccount']>>): SecretRotationConfig[] => [{
      name: 'op-token',
      type: 'op-service-account',
      opServiceAccount: { ...account, ...opServiceAccount },
      onePassword: { itemId: 'Service account', field: 'credential' },
      environments: ['production'],
    }]

    it('with githubEnvironment, reads the fingerprint from that environment only', async () => {
      const { execFile } = await import('node:child_process')
      vi.mocked(execFile).mockImplementation(
        ((..._args: unknown[]) => Promise.resolve({ stdout: 'ops_token\n', stderr: '' })) as never,
      )
      const { verifyGitHubSecrets } = await import('./verify-github.js')
      const fp = computeFingerprint('ops_token')
      const ciSecrets = mockCiSecrets({ OP_SERVICE_ACCOUNT_TOKEN: fp })

      const results = await verifyGitHubSecrets(
        entry({ githubRepo: 'my-org/my-app', githubSecretName: 'OP_SERVICE_ACCOUNT_TOKEN', githubEnvironment: 'production-deploy' }),
        'production', ciSecrets,
      )

      expect(vi.mocked(ciSecrets.getFingerprint).mock.calls).toEqual([['my-org', 'my-app', 'OP_SERVICE_ACCOUNT_TOKEN', 'production-deploy']])
      expect(results).toEqual([{
        secretName: 'OP_SERVICE_ACCOUNT_TOKEN',
        repo: 'my-org/my-app',
        githubEnvironment: 'production-deploy',
        status: 'ok',
        opFingerprint: fp,
        githubFingerprint: fp,
      }])
    })

    it('without githubRepo and githubSecretName, has nothing to verify and reads nothing', async () => {
      const { execFile } = await import('node:child_process')
      vi.mocked(execFile).mockClear()
      const { verifyGitHubSecrets } = await import('./verify-github.js')
      const ciSecrets = mockCiSecrets({})

      const results = await verifyGitHubSecrets(entry({ settingsLocalPath: '.claude/settings.local.json' }), 'production', ciSecrets)

      expect(results).toEqual([])
      expect(vi.mocked(execFile)).not.toHaveBeenCalled()
      expect(ciSecrets.getFingerprint).not.toHaveBeenCalled()
    })
  })

  describe('GitHub environment targets (githubEnvironment)', () => {
    const secrets: SecretRotationConfig[] = [{
      name: 'storage-write-key',
      type: 'external',
      onePassword: { itemId: 'Storage write key', field: 'secret_access_key' },
      github: [
        { owner: 'my-org', repo: 'my-app', githubEnvironment: 'production-deploy', secretName: 'STORAGE_KEY' },
        { owner: 'my-org', repo: 'my-app', githubEnvironment: 'missing-env', secretName: 'STORAGE_KEY' },
        { owner: 'my-org', repo: 'my-app', secretName: 'STORAGE_KEY' },
      ],
      environments: ['production'],
    }]

    it('reads each fingerprint where its target keeps it, and reports a missing environment without stopping', async () => {
      const { execFile } = await import('node:child_process')
      vi.mocked(execFile).mockImplementation(
        ((..._args: unknown[]) => Promise.resolve({ stdout: 'v1\n', stderr: '' })) as never,
      )
      const { verifyGitHubSecrets } = await import('./verify-github.js')
      const fp = computeFingerprint('v1')
      const ciSecrets: CISecretStore = {
        upsertSecret: vi.fn(),
        upsertFingerprint: vi.fn(),
        getFingerprint: vi.fn(async (_o: string, _r: string, _n: string, environment?: string) => {
          if (environment === 'missing-env') throw new Error('GitHub environment "missing-env" not found in my-org/my-app')
          return environment === 'production-deploy' ? fp : 'fp:stale'
        }),
      }

      const results = await verifyGitHubSecrets(secrets, 'production', ciSecrets)

      expect(vi.mocked(ciSecrets.getFingerprint).mock.calls).toEqual([
        ['my-org', 'my-app', 'STORAGE_KEY', 'production-deploy'],
        ['my-org', 'my-app', 'STORAGE_KEY', 'missing-env'],
        ['my-org', 'my-app', 'STORAGE_KEY'],
      ])
      expect(results).toEqual([
        { secretName: 'STORAGE_KEY', repo: 'my-org/my-app', githubEnvironment: 'production-deploy', status: 'ok', opFingerprint: fp, githubFingerprint: fp },
        { secretName: 'STORAGE_KEY', repo: 'my-org/my-app', githubEnvironment: 'missing-env', status: 'error', opFingerprint: fp, error: 'GitHub environment "missing-env" not found in my-org/my-app' },
        { secretName: 'STORAGE_KEY', repo: 'my-org/my-app', status: 'mismatch', opFingerprint: fp, githubFingerprint: 'fp:stale' },
      ])
    })
  })
})

describe('verifyGitHubSecrets with fingerprintKey', () => {
  const KEY = 'a-long-random-fingerprint-key'
  const REPOSITORY = { owner: 'my-org', repo: 'my-app', secretName: 'STORAGE_KEY' }
  const ENVIRONMENT = { ...REPOSITORY, githubEnvironment: 'production-deploy' }

  const secret = (github: SecretRotationConfig['github'], overrides: Partial<SecretRotationConfig> = {}): SecretRotationConfig => ({
    name: 'storage-write-key',
    type: 'external',
    onePassword: { itemId: 'Storage write key', field: 'secret_access_key' },
    github,
    environments: ['production'],
    ...overrides,
  })

  /** A store that answers by target: `repository` for the repository's own variable, `environment` for the environment's. */
  const store = (repository: string | null, environment: string | null = null): CISecretStore => ({
    upsertSecret: vi.fn(),
    upsertFingerprint: vi.fn(),
    getFingerprint: vi.fn(async (_o: string, _r: string, _n: string, githubEnvironment?: string) =>
      (githubEnvironment === undefined ? repository : environment)),
  })

  /** What 1Password holds, for the `op` the module starts. */
  async function opHolds(value: string) {
    const { execFile } = await import('node:child_process')
    vi.mocked(execFile).mockReset()
    vi.mocked(execFile).mockImplementation(((..._args: unknown[]) => Promise.resolve({ stdout: `${value}\n`, stderr: '' })) as never)
    return vi.mocked(execFile)
  }

  const keyReader = (key = KEY) => vi.fn(async () => key)

  it('reports OK for each target that holds the keyed fingerprint of its own target', async () => {
    await opHolds('v1')
    const { verifyGitHubSecrets } = await import('./verify-github.js')
    const repositoryFp = computeKeyedFingerprint(KEY, REPOSITORY, 'v1')
    const environmentFp = computeKeyedFingerprint(KEY, ENVIRONMENT, 'v1')

    const results = await verifyGitHubSecrets(
      [secret([REPOSITORY, ENVIRONMENT])], 'production', store(repositoryFp, environmentFp), { fingerprintKey: keyReader() },
    )

    expect(repositoryFp).not.toBe(environmentFp)
    expect(results).toEqual([
      { secretName: 'STORAGE_KEY', repo: 'my-org/my-app', status: 'ok', opFingerprint: repositoryFp, githubFingerprint: repositoryFp },
      {
        secretName: 'STORAGE_KEY', repo: 'my-org/my-app', githubEnvironment: 'production-deploy', status: 'ok',
        opFingerprint: environmentFp, githubFingerprint: environmentFp,
      },
    ])
  })

  it('reports a fingerprint that belongs to another target as a mismatch', async () => {
    await opHolds('v1')
    const { verifyGitHubSecrets } = await import('./verify-github.js')
    // The environment's variable holds the repository's fingerprint: same key, same value, wrong place.
    const repositoryFp = computeKeyedFingerprint(KEY, REPOSITORY, 'v1')

    const results = await verifyGitHubSecrets(
      [secret([ENVIRONMENT])], 'production', store(null, repositoryFp), { fingerprintKey: keyReader() },
    )

    expect(results.map((r) => r.status)).toEqual(['mismatch'])
  })

  it('reports an fp: fingerprint as old-format, whether or not it is the fingerprint of the value', async () => {
    await opHolds('v1')
    const { verifyGitHubSecrets } = await import('./verify-github.js')
    const keyed = computeKeyedFingerprint(KEY, REPOSITORY, 'v1')

    for (const stored of [computeFingerprint('v1'), computeFingerprint('another-value')]) {
      const results = await verifyGitHubSecrets([secret([REPOSITORY])], 'production', store(stored), { fingerprintKey: keyReader() })
      expect(results).toEqual([
        { secretName: 'STORAGE_KEY', repo: 'my-org/my-app', status: 'old-format', opFingerprint: keyed, githubFingerprint: stored },
      ])
    }
  })

  it('reports a keyed fingerprint of another value, or under another key, as a mismatch', async () => {
    await opHolds('v1')
    const { verifyGitHubSecrets } = await import('./verify-github.js')

    for (const stored of [computeKeyedFingerprint(KEY, REPOSITORY, 'v0'), computeKeyedFingerprint('the-key-before', REPOSITORY, 'v1')]) {
      const results = await verifyGitHubSecrets([secret([REPOSITORY])], 'production', store(stored), { fingerprintKey: keyReader() })
      expect(results.map((r) => r.status)).toEqual(['mismatch'])
    }
  })

  it('reports a target with no fingerprint variable as unverified, as without a key', async () => {
    await opHolds('v1')
    const { verifyGitHubSecrets } = await import('./verify-github.js')

    const results = await verifyGitHubSecrets([secret([REPOSITORY])], 'production', store(null), { fingerprintKey: keyReader() })

    expect(results).toEqual([{
      secretName: 'STORAGE_KEY', repo: 'my-org/my-app', status: 'unverified',
      opFingerprint: computeKeyedFingerprint(KEY, REPOSITORY, 'v1'), githubFingerprint: null,
    }])
  })

  it('without a key, an fp2: fingerprint is a mismatch and an fp: one is compared as before', async () => {
    await opHolds('v1')
    const { verifyGitHubSecrets } = await import('./verify-github.js')

    const results = await verifyGitHubSecrets(
      [secret([REPOSITORY, ENVIRONMENT])], 'production', store(computeFingerprint('v1'), computeKeyedFingerprint(KEY, ENVIRONMENT, 'v1')),
    )

    expect(results.map((r) => r.status)).toEqual(['ok', 'mismatch'])
    expect(results.map((r) => r.opFingerprint)).toEqual([computeFingerprint('v1'), computeFingerprint('v1')])
  })

  it('does not read the key when no GitHub target is checked', async () => {
    const op = await opHolds('v1')
    const { verifyGitHubSecrets } = await import('./verify-github.js')
    const fingerprintKey = keyReader()

    const results = await verifyGitHubSecrets([
      secret([REPOSITORY], { environments: ['preview'] }),
      secret([REPOSITORY], { onePassword: undefined }),
      secret(undefined),
    ], 'production', store(null), { fingerprintKey })

    expect(results).toEqual([])
    expect(fingerprintKey).not.toHaveBeenCalled()
    expect(op).not.toHaveBeenCalled()
  })

  it('throws when the key cannot be read, before any value or fingerprint is read', async () => {
    const op = await opHolds('v1')
    const { verifyGitHubSecrets } = await import('./verify-github.js')
    const ciSecrets = store(computeFingerprint('v1'))
    const fingerprintKey = vi.fn(async (): Promise<string> => {
      throw new Error('Failed to read fingerprintKey: not signed in')
    })

    await expect(verifyGitHubSecrets([secret([REPOSITORY])], 'production', ciSecrets, { fingerprintKey }))
      .rejects.toThrow('Failed to read fingerprintKey: not signed in')

    expect(op).not.toHaveBeenCalled()
    expect(ciSecrets.getFingerprint).not.toHaveBeenCalled()
  })
})
