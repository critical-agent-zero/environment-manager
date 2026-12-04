import { describe, it, expect, vi } from 'vitest'
import { reconcileGitHubSecrets, type SecretReader } from './reconcile-github.js'
import type { CISecretStore, SecretRotationConfig } from './types.js'
import { computeFingerprint } from './fingerprint.js'

function mockCiSecrets(): CISecretStore {
  return {
    upsertSecret: vi.fn(),
    upsertFingerprint: vi.fn(),
    getFingerprint: vi.fn(async () => null),
  }
}

function mockReadSecret(value: string): SecretReader {
  return vi.fn(async () => value)
}

describe('reconcileGitHubSecrets', () => {
  it('returns empty array when no secrets match the environment', async () => {
    const secrets: SecretRotationConfig[] = [{
      name: 'my-secret',
      type: 'random',
      github: [{ owner: 'org', repo: 'repo', secretName: 'MY_SECRET' }],
      onePassword: { itemId: 'op-1', field: 'secret' },
      environments: ['production'],
    }]
    const ciSecrets = mockCiSecrets()
    const reader = mockReadSecret('value')

    const results = await reconcileGitHubSecrets(secrets, 'preview', ciSecrets, reader)

    expect(results).toEqual([])
  })

  it('reports ok when fingerprints match', async () => {
    const reader = mockReadSecret('current-secret')
    const ciSecrets = mockCiSecrets()
    vi.mocked(ciSecrets.getFingerprint).mockResolvedValue(computeFingerprint('current-secret'))

    const secrets: SecretRotationConfig[] = [{
      name: 'my-secret',
      type: 'random',
      github: [{ owner: 'org', repo: 'repo', secretName: 'MY_SECRET' }],
      onePassword: { itemId: 'op-1', field: 'secret' },
      environments: ['preview'],
    }]

    const results = await reconcileGitHubSecrets(secrets, 'preview', ciSecrets, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('ok')
    expect(results[0].secretName).toBe('MY_SECRET')
    expect(ciSecrets.upsertSecret).not.toHaveBeenCalled()
  })

  it('updates GitHub when fingerprint does not match', async () => {
    const reader = mockReadSecret('new-rotated-secret')
    const ciSecrets = mockCiSecrets()
    vi.mocked(ciSecrets.getFingerprint).mockResolvedValue(computeFingerprint('old-secret'))

    const secrets: SecretRotationConfig[] = [{
      name: 'my-secret',
      type: 'random',
      github: [{ owner: 'org', repo: 'repo', secretName: 'MY_SECRET' }],
      onePassword: { itemId: 'op-1', field: 'secret' },
      environments: ['preview'],
    }]

    const results = await reconcileGitHubSecrets(secrets, 'preview', ciSecrets, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('updated')
    expect(ciSecrets.upsertSecret).toHaveBeenCalledWith('org', 'repo', 'MY_SECRET', 'new-rotated-secret')
    expect(ciSecrets.upsertFingerprint).toHaveBeenCalledWith(
      'org', 'repo', 'MY_SECRET', computeFingerprint('new-rotated-secret'),
    )
  })

  it('updates GitHub when no fingerprint exists (unverified)', async () => {
    const reader = mockReadSecret('secret-value')
    const ciSecrets = mockCiSecrets()
    vi.mocked(ciSecrets.getFingerprint).mockResolvedValue(null)

    const secrets: SecretRotationConfig[] = [{
      name: 'my-secret',
      type: 'random',
      github: [{ owner: 'org', repo: 'repo', secretName: 'MY_SECRET' }],
      onePassword: { itemId: 'op-1', field: 'secret' },
      environments: ['production'],
    }]

    const results = await reconcileGitHubSecrets(secrets, 'production', ciSecrets, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('updated')
    expect(ciSecrets.upsertSecret).toHaveBeenCalled()
    expect(ciSecrets.upsertFingerprint).toHaveBeenCalled()
  })

  it('skips secrets without onePassword config', async () => {
    const ciSecrets = mockCiSecrets()
    const reader = mockReadSecret('value')

    const secrets: SecretRotationConfig[] = [{
      name: 'no-op',
      type: 'random',
      github: [{ owner: 'org', repo: 'repo', secretName: 'NO_OP' }],
      environments: ['production'],
    }]

    const results = await reconcileGitHubSecrets(secrets, 'production', ciSecrets, reader)

    expect(results).toEqual([])
  })

  it('skips secrets without github targets', async () => {
    const ciSecrets = mockCiSecrets()
    const reader = mockReadSecret('value')

    const secrets: SecretRotationConfig[] = [{
      name: 'no-gh',
      type: 'random',
      onePassword: { itemId: 'op-1', field: 'secret' },
      environments: ['production'],
    }]

    const results = await reconcileGitHubSecrets(secrets, 'production', ciSecrets, reader)

    expect(results).toEqual([])
  })

  it('reports error when 1Password read fails', async () => {
    const reader: SecretReader = vi.fn(async () => { throw new Error('op not found') })
    const ciSecrets = mockCiSecrets()

    const secrets: SecretRotationConfig[] = [{
      name: 'my-secret',
      type: 'random',
      github: [{ owner: 'org', repo: 'repo', secretName: 'MY_SECRET' }],
      onePassword: { itemId: 'op-1', field: 'secret' },
      environments: ['production'],
    }]

    const results = await reconcileGitHubSecrets(secrets, 'production', ciSecrets, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('error')
    expect(results[0].error).toContain('failed to resolve 1Password value')
  })

  it('reports error when GitHub operation fails', async () => {
    const reader = mockReadSecret('value')
    const ciSecrets = mockCiSecrets()
    vi.mocked(ciSecrets.getFingerprint).mockRejectedValue(new Error('github api down'))

    const secrets: SecretRotationConfig[] = [{
      name: 'my-secret',
      type: 'random',
      github: [{ owner: 'org', repo: 'repo', secretName: 'MY_SECRET' }],
      onePassword: { itemId: 'op-1', field: 'secret' },
      environments: ['production'],
    }]

    const results = await reconcileGitHubSecrets(secrets, 'production', ciSecrets, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('error')
    expect(results[0].error).toContain('GitHub operation failed')
  })

  it('handles op-service-account github targets', async () => {
    const reader = mockReadSecret('sa-token')
    const ciSecrets = mockCiSecrets()
    vi.mocked(ciSecrets.getFingerprint).mockResolvedValue(null)

    const secrets: SecretRotationConfig[] = [{
      name: 'op-sa',
      type: 'op-service-account',
      opServiceAccount: {
        accountName: 'test',
        vault: 'V',
        permissions: 'read',
        expiresIn: '90d',
        settingsLocalPath: '.claude/settings.local.json',
        githubSecretName: 'OP_TOKEN',
        githubRepo: 'acme/app',
      },
      onePassword: { itemId: 'op-1', field: 'token' },
      environments: ['production'],
    }]

    const results = await reconcileGitHubSecrets(secrets, 'production', ciSecrets, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('updated')
    expect(ciSecrets.upsertSecret).toHaveBeenCalledWith('acme', 'app', 'OP_TOKEN', 'sa-token')
  })

  describe('an op-service-account entry that chooses where its token goes', () => {
    const account = { accountName: 'my-app-automation', vault: 'My Vault', permissions: 'read_items', expiresIn: '90d' }
    const entry = (
      opServiceAccount: Partial<NonNullable<SecretRotationConfig['opServiceAccount']>>,
      github?: SecretRotationConfig['github'],
    ): SecretRotationConfig[] => [{
      name: 'op-token',
      type: 'op-service-account',
      opServiceAccount: { ...account, ...opServiceAccount },
      onePassword: { itemId: 'Service account', field: 'credential' },
      ...(github ? { github } : {}),
      environments: ['production'],
    }]

    it('with githubEnvironment, writes the token and its fingerprint to that environment and nothing at repository level', async () => {
      const ciSecrets = mockCiSecrets()
      const results = await reconcileGitHubSecrets(
        entry({ githubRepo: 'my-org/my-app', githubSecretName: 'OP_SERVICE_ACCOUNT_TOKEN', githubEnvironment: 'production-deploy' }),
        'production', ciSecrets, mockReadSecret('ops_token'),
      )

      expect(vi.mocked(ciSecrets.getFingerprint).mock.calls).toEqual([['my-org', 'my-app', 'OP_SERVICE_ACCOUNT_TOKEN', 'production-deploy']])
      expect(vi.mocked(ciSecrets.upsertSecret).mock.calls).toEqual([['my-org', 'my-app', 'OP_SERVICE_ACCOUNT_TOKEN', 'ops_token', 'production-deploy']])
      expect(vi.mocked(ciSecrets.upsertFingerprint).mock.calls).toEqual([
        ['my-org', 'my-app', 'OP_SERVICE_ACCOUNT_TOKEN', computeFingerprint('ops_token'), 'production-deploy'],
      ])
      expect(results).toEqual([{ secretName: 'OP_SERVICE_ACCOUNT_TOKEN', repo: 'my-org/my-app', githubEnvironment: 'production-deploy', status: 'updated' }])
    })

    it('without githubRepo and githubSecretName, writes nothing and does not read the token', async () => {
      const ciSecrets = mockCiSecrets()
      const reader = mockReadSecret('ops_token')
      const results = await reconcileGitHubSecrets(entry({ settingsLocalPath: '.claude/settings.local.json' }), 'production', ciSecrets, reader)

      expect(results).toEqual([])
      expect(reader).not.toHaveBeenCalled()
      expect(ciSecrets.getFingerprint).not.toHaveBeenCalled()
      expect(ciSecrets.upsertSecret).not.toHaveBeenCalled()
      expect(ciSecrets.upsertFingerprint).not.toHaveBeenCalled()
    })

    it('without the pair, uses the `github` targets alone', async () => {
      const ciSecrets = mockCiSecrets()
      const results = await reconcileGitHubSecrets(
        entry({}, [{ owner: 'my-org', repo: 'my-app', githubEnvironment: 'production-deploy', secretName: 'OP_TOKEN' }]),
        'production', ciSecrets, mockReadSecret('ops_token'),
      )

      expect(vi.mocked(ciSecrets.upsertSecret).mock.calls).toEqual([['my-org', 'my-app', 'OP_TOKEN', 'ops_token', 'production-deploy']])
      expect(results).toEqual([{ secretName: 'OP_TOKEN', repo: 'my-org/my-app', githubEnvironment: 'production-deploy', status: 'updated' }])
    })
  })

  it('appends _preview to 1Password field for preview env', async () => {
    const reader: SecretReader = vi.fn(async () => 'value')
    const ciSecrets = mockCiSecrets()
    vi.mocked(ciSecrets.getFingerprint).mockResolvedValue(computeFingerprint('value'))

    const secrets: SecretRotationConfig[] = [{
      name: 'my-secret',
      type: 'random',
      github: [{ owner: 'org', repo: 'repo', secretName: 'MY_SECRET' }],
      onePassword: { itemId: 'op-1', field: 'secret' },
      environments: ['preview'],
    }]

    await reconcileGitHubSecrets(secrets, 'preview', ciSecrets, reader)

    expect(reader).toHaveBeenCalledWith('op-1', 'secret_preview')
  })

  describe('GitHub environment targets (githubEnvironment)', () => {
    const secret = (github: SecretRotationConfig['github']): SecretRotationConfig[] => [{
      name: 'storage-write-key',
      type: 'external',
      onePassword: { itemId: 'Storage write key', field: 'secret_access_key' },
      github,
      environments: ['production'],
    }]

    it('writes the secret and its fingerprint to the named environment only', async () => {
      const ciSecrets = mockCiSecrets()
      const results = await reconcileGitHubSecrets(
        secret([{ owner: 'my-org', repo: 'my-app', githubEnvironment: 'production-deploy', secretName: 'STORAGE_KEY' }]),
        'production', ciSecrets, mockReadSecret('v1'),
      )

      expect(ciSecrets.getFingerprint).toHaveBeenCalledWith('my-org', 'my-app', 'STORAGE_KEY', 'production-deploy')
      expect(ciSecrets.upsertSecret).toHaveBeenCalledWith('my-org', 'my-app', 'STORAGE_KEY', 'v1', 'production-deploy')
      expect(ciSecrets.upsertFingerprint).toHaveBeenCalledWith('my-org', 'my-app', 'STORAGE_KEY', computeFingerprint('v1'), 'production-deploy')
      expect(results).toEqual([{ secretName: 'STORAGE_KEY', repo: 'my-org/my-app', githubEnvironment: 'production-deploy', status: 'updated' }])
    })

    it('keeps a repository target exactly as before beside an environment target of the same secret', async () => {
      const ciSecrets = mockCiSecrets()
      await reconcileGitHubSecrets(
        secret([
          { owner: 'my-org', repo: 'my-app', secretName: 'STORAGE_KEY' },
          { owner: 'my-org', repo: 'my-app', githubEnvironment: 'production-deploy', secretName: 'STORAGE_KEY' },
        ]),
        'production', ciSecrets, mockReadSecret('v1'),
      )

      expect(vi.mocked(ciSecrets.upsertSecret).mock.calls).toEqual([
        ['my-org', 'my-app', 'STORAGE_KEY', 'v1'],
        ['my-org', 'my-app', 'STORAGE_KEY', 'v1', 'production-deploy'],
      ])
      expect(vi.mocked(ciSecrets.upsertFingerprint).mock.calls.map((c) => c.length)).toEqual([4, 5])
    })

    it('reports a missing environment on its own target and carries on with the others', async () => {
      const ciSecrets = mockCiSecrets()
      vi.mocked(ciSecrets.getFingerprint).mockImplementation(async (_o, _r, _n, environment) => {
        if (environment === 'missing-env') throw new Error('GitHub environment "missing-env" not found in my-org/my-app')
        return null
      })
      const results = await reconcileGitHubSecrets(
        secret([
          { owner: 'my-org', repo: 'my-app', githubEnvironment: 'missing-env', secretName: 'STORAGE_KEY' },
          { owner: 'my-org', repo: 'my-app', secretName: 'STORAGE_KEY' },
        ]),
        'production', ciSecrets, mockReadSecret('v1'),
      )

      expect(results.map((r) => [r.githubEnvironment, r.status])).toEqual([['missing-env', 'error'], [undefined, 'updated']])
      expect(results[0].error).toContain('GitHub environment "missing-env" not found in my-org/my-app')
      expect(vi.mocked(ciSecrets.upsertSecret).mock.calls).toEqual([['my-org', 'my-app', 'STORAGE_KEY', 'v1']])
    })
  })
})
