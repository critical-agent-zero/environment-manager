import { describe, it, expect, vi, beforeEach } from 'vitest'
import type {
  Adapters,
  DatabaseRotationConfig,
  SecretRotationConfig,
} from './types.js'

// Mock node:child_process before importing rotate module
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}))

// Mock node:util to return promisified execFile
vi.mock('node:util', async () => {
  const actual = await vi.importActual<typeof import('node:util')>('node:util')
  return {
    ...actual,
    promisify: vi.fn((fn: unknown) => fn),
  }
})

// Mock node:crypto for randomBytes
vi.mock('node:crypto', async () => {
  const actual = await vi.importActual<typeof import('node:crypto')>('node:crypto')
  return {
    ...actual,
    randomBytes: vi.fn(() => Buffer.from('deadbeefcafebabe', 'hex')),
  }
})

function createMockAdapters(): Adapters {
  return {
    secrets: {
      canResolve: () => false,
      resolve: vi.fn(),
      write: vi.fn(),
    },
    database: {
      resetRolePassword: vi.fn(async () => 'new-pass'),
      getConnectionUri: vi.fn(async () => 'postgres://user:new-pass@host/db'),
    },
    idpDatabase: {
      updateOidcClientSecret: vi.fn(),
    },
    ciSecrets: {
      upsertSecret: vi.fn(),
      upsertFingerprint: vi.fn(),
      getFingerprint: vi.fn(),
    },
  }
}

describe('rotateDatabase', () => {
  let adapters: Adapters
  let db: DatabaseRotationConfig

  beforeEach(() => {
    vi.clearAllMocks()
    adapters = createMockAdapters()
    db = {
      name: 'mydb',
      neon: {
        projectId: 'neon-proj-1',
        productionBranchId: 'br-prod-1',
        previewBranchId: 'br-preview-1',
        roleName: 'neondb_owner',
      },
      onePassword: {
        itemId: 'op-item-1',
        field: 'connectionString',
      },
    }
  })

  it('resets password, gets URI, writes to 1Password', async () => {
    const { rotateDatabase } = await import('./rotate.js')

    const results = await rotateDatabase(db, 'production', adapters, false)

    // Should reset role password with production branch
    expect(adapters.database!.resetRolePassword).toHaveBeenCalledWith(
      'neon-proj-1', 'br-prod-1', 'neondb_owner',
    )

    // Should get connection URI
    expect(adapters.database!.getConnectionUri).toHaveBeenCalledWith(
      'neon-proj-1', 'br-prod-1', 'neondb_owner',
    )

    // Should write connection URI to 1Password
    expect(adapters.secrets.write).toHaveBeenCalledWith(
      'op-item-1', 'connectionString', 'postgres://user:new-pass@host/db',
    )

    // Should return ok outcome
    expect(results).toEqual([
      expect.objectContaining({
        name: 'mydb',
        env: 'production',
        status: 'ok',
      }),
    ])
  })

  it('uses preview branch ID for preview env', async () => {
    const { rotateDatabase } = await import('./rotate.js')

    await rotateDatabase(db, 'preview', adapters, false)

    expect(adapters.database!.resetRolePassword).toHaveBeenCalledWith(
      'neon-proj-1', 'br-preview-1', 'neondb_owner',
    )
    expect(adapters.database!.getConnectionUri).toHaveBeenCalledWith(
      'neon-proj-1', 'br-preview-1', 'neondb_owner',
    )
  })

  it('aborts rotation when 1Password write fails', async () => {
    const { rotateDatabase } = await import('./rotate.js')

    vi.mocked(adapters.secrets.write).mockRejectedValueOnce(new Error('1OP auth timeout'))

    await expect(
      rotateDatabase(db, 'production', adapters, false),
    ).rejects.toThrow('1OP auth timeout')

    // Neon was called (password already reset — can't undo)
    expect(adapters.database!.resetRolePassword).toHaveBeenCalled()
  })

  it('substitutes password when getConnectionUri returns stale password', async () => {
    const { rotateDatabase } = await import('./rotate.js')

    // resetRolePassword returns new password
    vi.mocked(adapters.database!.resetRolePassword).mockResolvedValueOnce('brand-new-pass')
    // getConnectionUri returns URI with OLD password
    vi.mocked(adapters.database!.getConnectionUri).mockResolvedValueOnce(
      'postgres://user:stale-pass@host/db?sslmode=verify-full',
    )

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await rotateDatabase(db, 'production', adapters, false)

    // Should warn about mismatch
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('stale password'),
    )

    // The URI written to 1Password should contain the NEW password
    const writtenUri = vi.mocked(adapters.secrets.write).mock.calls[0][2]
    expect(writtenUri).toContain('brand-new-pass')
    expect(writtenUri).not.toContain('stale-pass')

    warnSpy.mockRestore()
  })

  it('writes only to Neon and 1Password', async () => {
    const { rotateDatabase } = await import('./rotate.js')

    await rotateDatabase(db, 'production', adapters, false)

    // Neon + 1OP should be called
    expect(adapters.database!.resetRolePassword).toHaveBeenCalled()
    expect(adapters.secrets.write).toHaveBeenCalled()
  })

  it('returns dry-run result when dryRun is true (no API calls)', async () => {
    const { rotateDatabase } = await import('./rotate.js')

    const results = await rotateDatabase(db, 'production', adapters, true)

    // The dry run names the branch whose role password --apply would reset
    expect(results).toEqual([
      { name: 'mydb', env: 'production', status: 'dry-run', branchId: 'br-prod-1' },
    ])

    // No API calls should have been made
    expect(adapters.database!.resetRolePassword).not.toHaveBeenCalled()
    expect(adapters.database!.getConnectionUri).not.toHaveBeenCalled()
    expect(adapters.secrets.write).not.toHaveBeenCalled()
  })

  it('names the preview branch in a preview dry run', async () => {
    const { rotateDatabase } = await import('./rotate.js')

    expect(await rotateDatabase(db, 'preview', adapters, true)).toEqual([
      { name: 'mydb', env: 'preview', status: 'dry-run', branchId: 'br-preview-1' },
    ])
  })

  it('reports the branch it reset', async () => {
    const { rotateDatabase } = await import('./rotate.js')

    expect(await rotateDatabase(db, 'production', adapters, false)).toEqual([
      { name: 'mydb', env: 'production', status: 'ok', branchId: 'br-prod-1' },
    ])
  })

  it('writes the preview connection string to the _preview field', async () => {
    const { rotateDatabase } = await import('./rotate.js')

    await rotateDatabase(db, 'preview', adapters, false)

    expect(adapters.secrets.write).toHaveBeenCalledWith(
      'op-item-1', 'connectionString_preview', 'postgres://user:new-pass@host/db',
    )
  })

  describe('an environment other than production and preview', () => {
    function expectNothingCalled(): void {
      expect(adapters.database!.resetRolePassword).not.toHaveBeenCalled()
      expect(adapters.database!.getConnectionUri).not.toHaveBeenCalled()
      expect(adapters.secrets.write).not.toHaveBeenCalled()
    }

    it('is not rotated on the production branch: without a branch of its own the database is skipped', async () => {
      const { rotateDatabase } = await import('./rotate.js')

      for (const env of ['prod', 'staging']) {
        expect(await rotateDatabase(db, env, adapters, false)).toEqual([
          { name: 'mydb', env, status: 'skipped', error: `no Neon branch for "${env}"` },
        ])
      }
      expectNothingCalled()
    })

    it('is skipped in a dry run too, so the preview shows it', async () => {
      const { rotateDatabase } = await import('./rotate.js')

      expect(await rotateDatabase(db, 'staging', adapters, true)).toEqual([
        { name: 'mydb', env: 'staging', status: 'skipped', error: 'no Neon branch for "staging"' },
      ])
      expectNothingCalled()
    })

    it('uses its neon.branches entry and the base 1Password field', async () => {
      const { rotateDatabase } = await import('./rotate.js')
      db.neon = { projectId: 'neon-proj-1', branches: { live: 'br-live-1', preview: 'br-preview-1' }, roleName: 'neondb_owner' }

      expect(await rotateDatabase(db, 'live', adapters, false)).toEqual([
        { name: 'mydb', env: 'live', status: 'ok', branchId: 'br-live-1' },
      ])
      expect(adapters.database!.resetRolePassword).toHaveBeenCalledWith('neon-proj-1', 'br-live-1', 'neondb_owner')
      expect(adapters.database!.getConnectionUri).toHaveBeenCalledWith('neon-proj-1', 'br-live-1', 'neondb_owner')
      expect(adapters.secrets.write).toHaveBeenCalledWith(
        'op-item-1', 'connectionString', 'postgres://user:new-pass@host/db',
      )
    })

    it('takes preview from neon.branches as from previewBranchId', async () => {
      const { rotateDatabase } = await import('./rotate.js')
      db.neon = { projectId: 'neon-proj-1', branches: { live: 'br-live-1', preview: 'br-preview-1' }, roleName: 'neondb_owner' }

      await rotateDatabase(db, 'preview', adapters, false)

      expect(adapters.database!.resetRolePassword).toHaveBeenCalledWith('neon-proj-1', 'br-preview-1', 'neondb_owner')
      expect(adapters.secrets.write).toHaveBeenCalledWith(
        'op-item-1', 'connectionString_preview', 'postgres://user:new-pass@host/db',
      )
    })

    it('skips production when only neon.branches is given and it has no production key', async () => {
      const { rotateDatabase } = await import('./rotate.js')
      db.neon = { projectId: 'neon-proj-1', branches: { live: 'br-live-1' }, roleName: 'neondb_owner' }

      expect(await rotateDatabase(db, 'production', adapters, false)).toEqual([
        { name: 'mydb', env: 'production', status: 'skipped', error: 'no Neon branch for "production"' },
      ])
      expectNothingCalled()
    })
  })
})

describe('rotateSecret', () => {
  let adapters: Adapters

  beforeEach(() => {
    vi.resetModules()
    vi.doUnmock('node:fs')
    vi.clearAllMocks()
    adapters = createMockAdapters()
  })

  it('random secret: generates value, writes to 1Password', async () => {
    const { rotateSecret } = await import('./rotate.js')

    const secret: SecretRotationConfig = {
      name: 'JWT_SECRET',
      type: 'random',
      byteLength: 16,
      onePassword: { itemId: 'op-jwt', field: 'password' },
      environments: ['production'],
    }

    const results = await rotateSecret(secret, 'production', adapters, false)

    // Should write to 1Password
    expect(adapters.secrets.write).toHaveBeenCalledWith(
      'op-jwt', 'password', expect.any(String),
    )

    expect(results[0]).toEqual(expect.objectContaining({
      name: 'JWT_SECRET',
      env: 'production',
      status: 'ok',
    }))
  })

  it('writes to 1Password with _preview suffix for preview env', async () => {
    const { rotateSecret } = await import('./rotate.js')

    const secret: SecretRotationConfig = {
      name: 'MY_SECRET',
      type: 'random',
      byteLength: 16,
      onePassword: { itemId: 'op-item', field: 'my_secret' },
      environments: ['preview'],
    }

    await rotateSecret(secret, 'preview', adapters, false)

    // Should write to 1Password with _preview suffix
    expect(adapters.secrets.write).toHaveBeenCalledWith(
      'op-item', 'my_secret_preview', expect.any(String),
    )
  })

  it('skips external secrets during rotation', async () => {
    const { rotateSecret } = await import('./rotate.js')

    const secret: SecretRotationConfig = {
      name: 'VENDOR_API_TOKEN',
      type: 'external',
      onePassword: { itemId: 'op-ext', field: 'cloud' },
      environments: ['production'],
    }

    const results = await rotateSecret(secret, 'production', adapters, false)

    expect(results).toEqual([
      { name: 'VENDOR_API_TOKEN', env: 'production', status: 'skipped', error: 'external secrets are not rotated' },
    ])
    expect(adapters.secrets.write).not.toHaveBeenCalled()
  })

  it('skips rotation when skipRotation is true', async () => {
    const { rotateSecret } = await import('./rotate.js')

    const secret: SecretRotationConfig = {
      name: 'CI_ADMIN_TOKEN',
      type: 'github-pat',
      skipRotation: true,
      pat: {
        name: 'ci-admin',
        expirationDays: 30,
        permissions: { repository: { administration: 'write' } },
        repositories: ['app'],
        owner: 'acme',
      },
      onePassword: { itemId: 'op-ext', field: 'token' },
      environments: ['production'],
    }

    const results = await rotateSecret(secret, 'production', adapters, false)

    expect(results).toEqual([
      { name: 'CI_ADMIN_TOKEN', env: 'production', status: 'skipped', error: 'skipRotation is set' },
    ])
    expect(adapters.secrets.write).not.toHaveBeenCalled()
  })

  it('skips env not in secret.environments', async () => {
    const { rotateSecret } = await import('./rotate.js')

    const secret: SecretRotationConfig = {
      name: 'JWT_SECRET',
      type: 'random',
      byteLength: 32,
      environments: ['production'],
    }

    const results = await rotateSecret(secret, 'preview', adapters, false)

    expect(results).toEqual([])
  })

  it('dry-run returns status dry-run with no writes', async () => {
    const { rotateSecret } = await import('./rotate.js')

    const secret: SecretRotationConfig = {
      name: 'JWT_SECRET',
      type: 'random',
      byteLength: 32,
      environments: ['production'],
    }

    const results = await rotateSecret(secret, 'production', adapters, true)

    expect(results).toEqual([
      { name: 'JWT_SECRET', env: 'production', status: 'dry-run' },
    ])
    expect(adapters.secrets.write).not.toHaveBeenCalled()
  })

  it('idp-client: generates secret and writes to 1Password (no DB write)', async () => {
    const { rotateSecret } = await import('./rotate.js')

    const secret: SecretRotationConfig = {
      name: 'IDP_CLIENT_SECRET',
      type: 'idp-client',
      byteLength: 16,
      oidcClientId: 'client-123',
      idpDatabase: 'idp',
      onePassword: { itemId: 'op-idp-client', field: 'secret' },
      environments: ['production'],
    }

    const results = await rotateSecret(secret, 'production', adapters, false)

    // Should NOT write to IDP database (handled by sync)
    expect(adapters.idpDatabase!.updateOidcClientSecret).not.toHaveBeenCalled()

    // Should write to 1Password
    expect(adapters.secrets.write).toHaveBeenCalled()

    expect(results[0]).toEqual(expect.objectContaining({
      name: 'IDP_CLIENT_SECRET',
      env: 'production',
      status: 'ok',
    }))
  })

  it('external: skipped during rotation (value managed outside environment-manager)', async () => {
    const { rotateSecret } = await import('./rotate.js')

    const secret: SecretRotationConfig = {
      name: 'EXTERNAL_API_KEY',
      type: 'external',
      onePassword: { itemId: 'op-ext', field: 'apiKey' },
      environments: ['production'],
    }

    const results = await rotateSecret(secret, 'production', adapters, false)

    expect(results).toEqual([
      { name: 'EXTERNAL_API_KEY', env: 'production', status: 'skipped', error: 'external secrets are not rotated' },
    ])
    expect(adapters.secrets.write).not.toHaveBeenCalled()
  })

  it('github mappings: does not push to GitHub (handled by sync)', async () => {
    const { rotateSecret } = await import('./rotate.js')

    const secret: SecretRotationConfig = {
      name: 'DEPLOY_KEY',
      type: 'random',
      byteLength: 16,
      github: [{ owner: 'myorg', repo: 'myrepo', secretName: 'DEPLOY_KEY' }],
      environments: ['production'],
    }

    const results = await rotateSecret(secret, 'production', adapters, false)

    // GitHub push is handled by sync --apply via reconcileGitHubSecrets
    expect(adapters.ciSecrets!.upsertSecret).not.toHaveBeenCalled()
    expect(adapters.ciSecrets!.upsertFingerprint).not.toHaveBeenCalled()

    expect(results[0]).toEqual(expect.objectContaining({
      name: 'DEPLOY_KEY',
      env: 'production',
      status: 'ok',
    }))
  })

  it('random secret with format alphanumeric: generates a-zA-Z0-9 value', async () => {
    // Override randomBytes to return predictable bytes
    const { randomBytes } = await import('node:crypto')
    const mockRandomBytes = vi.mocked(randomBytes)
    // Return bytes that include values >= 248 (to test rejection) and valid values
    mockRandomBytes.mockReturnValueOnce(
      Buffer.from([65, 0, 250, 1, 255, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]) as never,
    )

    const { rotateSecret } = await import('./rotate.js')

    const secret: SecretRotationConfig = {
      name: 'BYPASS_SECRET',
      type: 'random',
      byteLength: 16,
      format: 'alphanumeric',
      onePassword: { itemId: 'op-bypass', field: 'bypass' },
      environments: ['production'],
    }

    await rotateSecret(secret, 'production', adapters, false)

    // The value written to 1Password should only contain a-zA-Z0-9
    const writtenValue = vi.mocked(adapters.secrets.write).mock.calls[0][2]
    expect(writtenValue).toMatch(/^[a-zA-Z0-9]+$/)
    expect(writtenValue).toHaveLength(16)
  })

  it('aborts rotation when 1Password write fails', async () => {
    const { rotateSecret } = await import('./rotate.js')

    vi.mocked(adapters.secrets.write).mockRejectedValueOnce(new Error('1OP auth timeout'))

    const secret: SecretRotationConfig = {
      name: 'JWT_SECRET',
      type: 'random',
      byteLength: 16,
      onePassword: { itemId: 'op-jwt', field: 'password' },
      environments: ['production'],
    }

    await expect(
      rotateSecret(secret, 'production', adapters, false),
    ).rejects.toThrow('1OP auth timeout')
  })

  it('writes only to 1Password', async () => {
    const { rotateSecret } = await import('./rotate.js')

    const secret: SecretRotationConfig = {
      name: 'JWT_SECRET',
      type: 'random',
      byteLength: 16,
      onePassword: { itemId: 'op-jwt', field: 'password' },
      environments: ['production'],
    }

    await rotateSecret(secret, 'production', adapters, false)

    // 1OP should be called
    expect(adapters.secrets.write).toHaveBeenCalled()
  })

  it('op-service-account: fails when OP_SERVICE_ACCOUNT_TOKEN is set', async () => {
    const { rotateSecret } = await import('./rotate.js')

    // biome-ignore lint/nursery/noProcessEnv: test needs to set env
    process.env.OP_SERVICE_ACCOUNT_TOKEN = 'some-token'

    const secret: SecretRotationConfig = {
      name: 'op-service-account',
      type: 'op-service-account',
      opServiceAccount: {
        accountName: 'test-account',
        vault: 'TestVault',
        permissions: 'read_items,write_items',
        expiresIn: '90d',
        githubSecretName: 'OP_SERVICE_ACCOUNT_TOKEN',
        githubRepo: 'test/repo',
      },
      onePassword: { itemId: 'op-item', field: 'op_token' },
      environments: ['production'],
    }

    const results = await rotateSecret(secret, 'production', adapters, false)

    expect(results[0]).toEqual(expect.objectContaining({
      status: 'error',
      error: expect.stringContaining('full user auth'),
    }))

    // biome-ignore lint/nursery/noProcessEnv: test cleanup
    delete process.env.OP_SERVICE_ACCOUNT_TOKEN
  })

  it('op-service-account: creates account and writes to 1OP (no GitHub push)', async () => {
    const { execFile } = await import('node:child_process')
    const mockExecFile = vi.mocked(execFile)

    // Mock: op service-account create returns token
    mockExecFile.mockImplementation(
      ((...args: unknown[]) => {
        const cmd = args[0] as string
        if (cmd === 'op') {
          return Promise.resolve({ stdout: 'ops_new_service_account_token\n', stderr: '' })
        }
        return Promise.resolve({ stdout: '', stderr: '' })
      }) as never,
    )

    // Mock fs for settings.local.json
    vi.doMock('node:fs', () => ({
      existsSync: () => true,
      mkdirSync: vi.fn(),
      readFileSync: () => JSON.stringify({ env: {} }),
      writeFileSync: vi.fn(),
      chmodSync: vi.fn(),
    }))

    const { rotateSecret } = await import('./rotate.js')
    const { computeFingerprint } = await import('./fingerprint.js')

    const secret: SecretRotationConfig = {
      name: 'op-sa-token',
      type: 'op-service-account',
      opServiceAccount: {
        accountName: 'test-account',
        vault: 'TestVault',
        permissions: 'read_items',
        expiresIn: '90d',
        settingsLocalPath: '.claude/settings.local.json',
        githubSecretName: 'OP_SERVICE_ACCOUNT_TOKEN',
        githubRepo: 'acme/app',
      },
      onePassword: { itemId: 'op-item', field: 'op_token' },
      environments: ['production'],
    }

    await rotateSecret(secret, 'production', adapters, false)

    // GitHub push is handled by sync --apply via reconcileGitHubSecrets
    expect(adapters.ciSecrets!.upsertSecret).not.toHaveBeenCalled()
    expect(adapters.ciSecrets!.upsertFingerprint).not.toHaveBeenCalled()
  })

  it('op-service-account: creates a missing settings file rather than losing the new token', async () => {
    const { execFile } = await import('node:child_process')
    vi.mocked(execFile).mockImplementation(
      ((...args: unknown[]) => Promise.resolve({ stdout: args[0] === 'op' ? 'ops_fresh_token\n' : '', stderr: '' })) as never,
    )
    const writeFileSync = vi.fn()
    const mkdirSync = vi.fn()
    const chmodSync = vi.fn()
    vi.doMock('node:fs', () => ({
      existsSync: () => false,
      readFileSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
      writeFileSync,
      mkdirSync,
      chmodSync: vi.fn(),
      chmodSync,
    }))

    const { rotateSecret } = await import('./rotate.js')
    const results = await rotateSecret({
      name: 'op-sa-token',
      type: 'op-service-account',
      opServiceAccount: {
        accountName: 'test-account', vault: 'TestVault', permissions: 'read_items', expiresIn: '90d',
        settingsLocalPath: '.claude/settings.local.json', githubSecretName: 'OP_SERVICE_ACCOUNT_TOKEN', githubRepo: 'o/r',
      },
      onePassword: { itemId: 'op-item', field: 'op_token' },
      environments: ['production'],
    }, 'production', adapters, false)

    expect(mkdirSync).toHaveBeenCalledWith('.claude', { recursive: true })
    expect(JSON.parse(writeFileSync.mock.calls[0][1])).toEqual({ env: { OP_SERVICE_ACCOUNT_TOKEN: 'ops_fresh_token' } })
    expect(writeFileSync.mock.calls[0][2]).toEqual({ encoding: 'utf-8', mode: 0o600 })
    expect(chmodSync).toHaveBeenCalledWith('.claude/settings.local.json', 0o600)
    expect(adapters.secrets.write).toHaveBeenCalledWith('op-item', 'op_token', 'ops_fresh_token')
    expect(results[0].status).toBe('ok')
  })

  it('op-service-account: in a scheduled run, stores the token in 1Password and leaves the settings file alone', async () => {
    const { execFile } = await import('node:child_process')
    vi.mocked(execFile).mockImplementation(
      ((...args: unknown[]) => Promise.resolve({ stdout: args[0] === 'op' ? 'ops_sched\n' : '', stderr: '' })) as never,
    )
    const writeFileSync = vi.fn()
    vi.doMock('node:fs', () => ({ existsSync: () => true, mkdirSync: vi.fn(), readFileSync: () => '{}', writeFileSync, chmodSync: vi.fn() }))
    process.env.EM_SCHEDULED = '1'
    try {
      const { rotateSecret } = await import('./rotate.js')
      const results = await rotateSecret({
        name: 'op-sa-token',
        type: 'op-service-account',
        opServiceAccount: {
          accountName: 'a', vault: 'V', permissions: 'read_items', expiresIn: '90d',
          settingsLocalPath: '.claude/settings.local.json', githubSecretName: 'T', githubRepo: 'o/r',
        },
        onePassword: { itemId: 'op-item', field: 'op_token' },
        environments: ['production'],
      }, 'production', adapters, false)
      expect(adapters.secrets.write).toHaveBeenCalledWith('op-item', 'op_token', 'ops_sched')
      expect(writeFileSync).not.toHaveBeenCalled()
      expect(results[0].status).toBe('ok')
    } finally {
      delete process.env.EM_SCHEDULED
    }
  })

  it('op-service-account: a settings write failure is a warning once the token is in 1Password', async () => {
    const { execFile } = await import('node:child_process')
    vi.mocked(execFile).mockImplementation(
      ((...args: unknown[]) => Promise.resolve({ stdout: args[0] === 'op' ? 'ops_x\n' : '', stderr: '' })) as never,
    )
    vi.doMock('node:fs', () => ({
      existsSync: () => true, mkdirSync: vi.fn(), readFileSync: () => '{}', chmodSync: vi.fn(),
      writeFileSync: () => { throw new Error('EPERM') },
    }))
    const { rotateSecret } = await import('./rotate.js')
    const results = await rotateSecret({
      name: 'op-sa-token',
      type: 'op-service-account',
      opServiceAccount: {
        accountName: 'a', vault: 'V', permissions: 'read_items', expiresIn: '90d',
        settingsLocalPath: '.claude/settings.local.json', githubSecretName: 'T', githubRepo: 'o/r',
      },
      onePassword: { itemId: 'op-item', field: 'op_token' },
      environments: ['production'],
    }, 'production', adapters, false)
    expect(adapters.secrets.write).toHaveBeenCalledWith('op-item', 'op_token', 'ops_x')
    expect(results[0].status).toBe('ok')
  })

  describe('op-service-account: without settingsLocalPath', () => {
    const entry: SecretRotationConfig = {
      name: 'op-sa-token',
      type: 'op-service-account',
      opServiceAccount: {
        accountName: 'a', vault: 'V', permissions: 'read_items', expiresIn: '90d',
        githubRepo: 'o/r', githubSecretName: 'T', githubEnvironment: 'production-deploy',
      },
      onePassword: { itemId: 'op-item', field: 'op_token' },
      environments: ['production'],
    }

    /** Rotates `entry` with a file system that records every use, and returns what was printed. */
    async function rotateRecorded(): Promise<{ status: string; printed: string; fsCalls: number }> {
      const { execFile } = await import('node:child_process')
      vi.mocked(execFile).mockImplementation(
        ((...args: unknown[]) => Promise.resolve({ stdout: args[0] === 'op' ? 'ops_no_file\n' : '', stderr: '' })) as never,
      )
      const fs = { existsSync: vi.fn(() => false), mkdirSync: vi.fn(), readFileSync: vi.fn(() => '{}'), writeFileSync: vi.fn(), chmodSync: vi.fn() }
      vi.doMock('node:fs', () => fs)
      const printed: string[] = []
      const spies = (['log', 'warn', 'error'] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { printed.push(args.join(' ')) }))
      try {
        const { rotateSecret } = await import('./rotate.js')
        const results = await rotateSecret(entry, 'production', adapters, false)
        return {
          status: results[0].status,
          printed: printed.join('\n'),
          fsCalls: Object.values(fs).reduce((n, fn) => n + fn.mock.calls.length, 0),
        }
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
    }

    it('stores the token in 1Password, and neither writes nor names a settings file', async () => {
      const { status, printed, fsCalls } = await rotateRecorded()

      expect(status).toBe('ok')
      expect(adapters.secrets.write).toHaveBeenCalledWith('op-item', 'op_token', 'ops_no_file')
      expect(fsCalls).toBe(0)
      // The account is created under the configured name and the UTC date and time.
      expect(printed).toMatch(/Creating new 1Password service account "a-\d{8}T\d{6}Z"/)
      expect(printed).not.toMatch(/undefined|settings|Updated|sync/i)
    })

    it('in a scheduled run, says nothing about a settings file to update later', async () => {
      process.env.EM_SCHEDULED = '1'
      try {
        const { status, printed, fsCalls } = await rotateRecorded()

        expect(status).toBe('ok')
        expect(adapters.secrets.write).toHaveBeenCalledWith('op-item', 'op_token', 'ops_no_file')
        expect(fsCalls).toBe(0)
        expect(printed).not.toMatch(/undefined|settings|Scheduled run|sync/i)
      } finally {
        delete process.env.EM_SCHEDULED
      }
    })

    it('and without onePassword, creates no account: its token would be kept nowhere', async () => {
      const { execFile } = await import('node:child_process')
      vi.mocked(execFile).mockClear()
      const { rotateSecret } = await import('./rotate.js')
      const { onePassword: _none, ...withoutField } = entry

      const results = await rotateSecret(withoutField, 'production', adapters, false)

      expect(results).toEqual([{
        name: 'op-sa-token',
        env: 'production',
        status: 'error',
        error: 'op-service-account has nowhere to keep the new token: give the entry `onePassword`, or `opServiceAccount.settingsLocalPath`',
      }])
      expect(vi.mocked(execFile)).not.toHaveBeenCalled()
      expect(adapters.secrets.write).not.toHaveBeenCalled()
    })
  })

  it('op-service-account: with a settings file and no onePassword, the token is kept in that file, as before', async () => {
    const { execFile } = await import('node:child_process')
    vi.mocked(execFile).mockImplementation(
      ((...args: unknown[]) => Promise.resolve({ stdout: args[0] === 'op' ? 'ops_file_only\n' : '', stderr: '' })) as never,
    )
    const writeFileSync = vi.fn()
    vi.doMock('node:fs', () => ({ existsSync: () => false, mkdirSync: vi.fn(), readFileSync: () => '{}', writeFileSync, chmodSync: vi.fn() }))

    const { rotateSecret } = await import('./rotate.js')
    const results = await rotateSecret({
      name: 'op-sa-token',
      type: 'op-service-account',
      opServiceAccount: { accountName: 'a', vault: 'V', permissions: 'read_items', expiresIn: '90d', settingsLocalPath: '.claude/settings.local.json' },
      environments: ['production'],
    }, 'production', adapters, false)

    expect(results[0].status).toBe('ok')
    expect(adapters.secrets.write).not.toHaveBeenCalled()
    expect(JSON.parse(writeFileSync.mock.calls[0][1])).toEqual({ env: { OP_SERVICE_ACCOUNT_TOKEN: 'ops_file_only' } })
  })

  describe('op-service-account: with a settings file and no onePassword, when the file will not take the token', () => {
    const fileOnly: SecretRotationConfig = {
      name: 'op-sa-token',
      type: 'op-service-account',
      opServiceAccount: { accountName: 'a', vault: 'V', permissions: 'read_items', expiresIn: '90d', settingsLocalPath: '.claude/settings.local.json' },
      environments: ['production'],
    }

    it('in a scheduled run, creates no account: the run does not write the file', async () => {
      const { execFile } = await import('node:child_process')
      const writeFileSync = vi.fn()
      vi.doMock('node:fs', () => ({ existsSync: () => true, mkdirSync: vi.fn(), readFileSync: () => '{}', writeFileSync, chmodSync: vi.fn() }))
      process.env.EM_SCHEDULED = '1'
      try {
        const { rotateSecret } = await import('./rotate.js')

        const results = await rotateSecret(fileOnly, 'production', adapters, false)

        expect(results).toEqual([{
          name: 'op-sa-token',
          env: 'production',
          status: 'error',
          error: 'op-service-account has nowhere to keep the new token in a scheduled run, which does not write .claude/settings.local.json: '
            + 'give the entry `onePassword`, or rotate it in the repository with `environment-manager rotate production --apply --secret op-sa-token`',
        }])
        expect(vi.mocked(execFile)).not.toHaveBeenCalled()
        expect(writeFileSync).not.toHaveBeenCalled()
      } finally {
        delete process.env.EM_SCHEDULED
      }
    })

    it('creates no account when the file is there and is not JSON', async () => {
      const { execFile } = await import('node:child_process')
      const writeFileSync = vi.fn()
      vi.doMock('node:fs', () => ({
        existsSync: () => true, mkdirSync: vi.fn(), writeFileSync, chmodSync: vi.fn(),
        readFileSync: () => '// a comment\n{ "env": { "OP_SERVICE_ACCOUNT_TOKEN": "ops_token_in_use" } }',
      }))
      const { rotateSecret } = await import('./rotate.js')

      const results = await rotateSecret(fileOnly, 'production', adapters, false)

      expect(results).toEqual([{
        name: 'op-sa-token',
        env: 'production',
        status: 'error',
        // Not what the parser says: that quotes the file, which may hold the token in use.
        error: '.claude/settings.local.json cannot be read (it is not valid JSON), and it is the only place this entry keeps the new token: '
          + 'fix the file, or give the entry `onePassword`',
      }])
      expect(vi.mocked(execFile)).not.toHaveBeenCalled()
      expect(writeFileSync).not.toHaveBeenCalled()
    })
  })

  it('op-service-account: an accountName that op would read as an option creates nothing', async () => {
    const { execFile } = await import('node:child_process')
    const { rotateSecret } = await import('./rotate.js')
    const results = await rotateSecret({
      name: 'op-sa-token',
      type: 'op-service-account',
      opServiceAccount: {
        accountName: '--raw', vault: 'V', permissions: 'read_items', expiresIn: '90d',
        // No settingsLocalPath: should the check ever be missing, this test must not write a file.
        githubSecretName: 'T', githubRepo: 'o/r',
      },
      onePassword: { itemId: 'op-item', field: 'op_token' },
      environments: ['production'],
    }, 'production', adapters, false)

    expect(results).toEqual([{
      name: 'op-sa-token',
      env: 'production',
      status: 'error',
      error: 'opServiceAccount.accountName "--raw" starts with "-": op would read it as an option',
    }])
    expect(vi.mocked(execFile)).not.toHaveBeenCalled()
    expect(adapters.secrets.write).not.toHaveBeenCalled()
  })

  describe('op-service-account: the name and the record of the account', () => {
    const entry: SecretRotationConfig = {
      name: 'op-token',
      type: 'op-service-account',
      opServiceAccount: { accountName: 'my-app-automation', vault: 'My Vault', permissions: 'read_items', expiresIn: '90d' },
      onePassword: { itemId: 'Service account', field: 'credential' },
      environments: ['production'],
    }
    const AT = new Date('2026-12-04T14:35:44.123Z')
    const TOKEN = 'ops_token_that_must_stay_out'

    /** The arguments `op` was started with, one list for each call. */
    async function opCalls(): Promise<string[][]> {
      const { execFile } = await import('node:child_process')
      return vi.mocked(execFile).mock.calls.filter((call) => call[0] === 'op').map((call) => call[1] as string[])
    }

    beforeEach(async () => {
      const { execFile } = await import('node:child_process')
      vi.mocked(execFile).mockImplementation(
        ((...args: unknown[]) => Promise.resolve({ stdout: args[0] === 'op' ? `${TOKEN}\n` : '', stderr: '' })) as never,
      )
      vi.doMock('node:fs', () => ({ existsSync: () => false, mkdirSync: vi.fn(), readFileSync: () => '{}', writeFileSync: vi.fn(), chmodSync: vi.fn() }))
    })

    it('creates the account as accountName plus the UTC date and time, and reports name, creation time and expiry', async () => {
      const { rotateSecret } = await import('./rotate.js')

      const results = await rotateSecret(entry, 'production', adapters, false, { now: () => AT })

      expect(await opCalls()).toEqual([
        ['service-account', 'create', 'my-app-automation-20261204T143544Z', '--expires-in=90d', '--vault=My Vault:read_items', '--raw'],
      ])
      expect(results).toEqual([{
        name: 'op-token',
        env: 'production',
        status: 'ok',
        serviceAccount: {
          accountName: 'my-app-automation-20261204T143544Z',
          createdAt: '2026-12-04T14:35:44.123Z',
          expiresIn: '90d',
          expiresAt: '2027-03-04T14:35:44.123Z',
        },
      }])
      expect(adapters.secrets.write).toHaveBeenCalledWith('Service account', 'credential', TOKEN)
    })

    it('never puts the token in what it returns or prints', async () => {
      const printed: string[] = []
      const spies = (['log', 'warn', 'error'] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { printed.push(args.join(' ')) }))
      try {
        const { rotateSecret } = await import('./rotate.js')
        const results = await rotateSecret(entry, 'production', adapters, false, { now: () => AT })

        expect(JSON.stringify(results)).not.toContain(TOKEN)
        expect(printed.join('\n')).toContain('Creating new 1Password service account "my-app-automation-20261204T143544Z"')
        expect(printed.join('\n')).not.toContain(TOKEN)
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
    })

    it('two rotations of one secret create accounts with different names', async () => {
      const { rotateSecret } = await import('./rotate.js')

      const [first] = await rotateSecret(entry, 'production', adapters, false, { now: () => AT })
      const [second] = await rotateSecret(entry, 'production', adapters, false, { now: () => new Date(AT.getTime() + 60_000) })
      // In the same second as the first: the caller says which names are taken.
      const [third] = await rotateSecret(entry, 'production', adapters, false, {
        now: () => AT,
        accountNamesInUse: [first.serviceAccount!.accountName, second.serviceAccount!.accountName],
      })

      const names = (await opCalls()).map((args) => args[2])
      expect(names).toEqual([
        'my-app-automation-20261204T143544Z',
        'my-app-automation-20261204T143644Z',
        'my-app-automation-20261204T143544Z-2',
      ])
      expect(new Set(names).size).toBe(3)
      expect([first, second, third].map((r) => r.serviceAccount!.accountName)).toEqual(names)
    })

    it('without a clock of its own, uses the time of the rotation', async () => {
      const { rotateSecret } = await import('./rotate.js')
      const before = Date.now()

      const [result] = await rotateSecret(entry, 'production', adapters, false)

      const { accountName, createdAt, expiresAt } = result.serviceAccount!
      expect(accountName).toMatch(/^my-app-automation-\d{8}T\d{6}Z$/)
      expect(Date.parse(createdAt)).toBeGreaterThanOrEqual(before)
      expect(Date.parse(createdAt)).toBeLessThanOrEqual(Date.now())
      expect(Date.parse(expiresAt!) - Date.parse(createdAt)).toBe(90 * 24 * 60 * 60 * 1000)
    })

    it('hands an expiresIn it cannot parse to op as written, and reports it as written with no expiry', async () => {
      const { rotateSecret } = await import('./rotate.js')
      const odd = { ...entry, opServiceAccount: { ...entry.opServiceAccount!, expiresIn: '3 months' } }

      const [result] = await rotateSecret(odd, 'production', adapters, false, { now: () => AT })

      expect((await opCalls())[0]).toContain('--expires-in=3 months')
      expect(result.serviceAccount).toEqual({
        accountName: 'my-app-automation-20261204T143544Z',
        createdAt: '2026-12-04T14:35:44.123Z',
        expiresIn: '3 months',
        expiresAt: null,
      })
    })

    it('reports no account for a preview, and none when the token could not be stored', async () => {
      const { rotateSecret } = await import('./rotate.js')

      expect(await rotateSecret(entry, 'production', adapters, true, { now: () => AT })).toEqual([
        { name: 'op-token', env: 'production', status: 'dry-run' },
      ])
      expect(await opCalls()).toEqual([])

      vi.mocked(adapters.secrets.write).mockRejectedValueOnce(new Error('1Password is locked'))
      await expect(rotateSecret(entry, 'production', adapters, false, { now: () => AT })).rejects.toThrow('1Password is locked')
    })

    it('reports a failure that names the account, and no account, when the settings file was the only place for the token and could not be written', async () => {
      vi.doMock('node:fs', () => ({
        existsSync: () => false, mkdirSync: vi.fn(), readFileSync: () => '{}', chmodSync: vi.fn(),
        writeFileSync: () => { throw new Error('EPERM') },
      }))
      const printed: string[] = []
      const spies = (['log', 'warn', 'error'] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { printed.push(args.join(' ')) }))
      try {
        const { rotateSecret } = await import('./rotate.js')
        const { onePassword: _none, ...fileOnly } = entry
        fileOnly.opServiceAccount = { ...entry.opServiceAccount!, settingsLocalPath: '.claude/settings.local.json' }

        const results = await rotateSecret(fileOnly, 'production', adapters, false, { now: () => AT })

        // No `serviceAccount`: the caller records and announces only an account whose token was kept.
        expect(results).toEqual([{
          name: 'op-token',
          env: 'production',
          status: 'error',
          error: 'could not write the new token to .claude/settings.local.json (EPERM), the only place this entry keeps it: '
            + 'the token of the new service account "my-app-automation-20261204T143544Z" is lost. '
            + 'Delete that account on 1Password.com, and keep the one it was to replace. '
            + 'Then make the file writable, or give the entry `onePassword`, and rotate again',
        }])
        expect(adapters.secrets.write).not.toHaveBeenCalled()
        expect(printed.join('\n')).not.toMatch(/the token is in 1Password/)
        expect(JSON.stringify(results) + printed.join('\n')).not.toContain(TOKEN)
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
    })
  })

  it('github-pat: errors, since GitHub has no API to create fine-grained PATs', async () => {
    const { rotateSecret } = await import('./rotate.js')

    const secret: SecretRotationConfig = {
      name: 'ci-admin-pat',
      type: 'github-pat',
      onePassword: { itemId: 'op-item-1', field: 'ci_admin_token' },
      github: [{ owner: 'acme', repo: 'app', secretName: 'CI_ADMIN_TOKEN' }],
      environments: ['production'],
    }

    const results = await rotateSecret(secret, 'production', adapters, false)

    expect(adapters.secrets.write).not.toHaveBeenCalled()
    expect(results[0]).toEqual(expect.objectContaining({
      name: 'ci-admin-pat',
      status: 'error',
      error: expect.stringContaining('no API'),
    }))
  })
})
