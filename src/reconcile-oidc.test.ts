import { describe, it, expect, vi } from 'vitest'
import { lookUpOidcClient, reconcileOidcClients, storedSecretMatches, type IdpClientSecret, type SecretReader } from './reconcile-oidc.js'
import type { Adapters, RotationConfig, DatabaseProvider, IdpDatabaseWriter } from './types.js'

function makeRotationConfig(overrides?: Partial<RotationConfig>): RotationConfig {
  return {
    databases: [
      {
        name: 'auth',
        neon: {
          projectId: 'neon-proj-1',
          productionBranchId: 'br-prod',
          previewBranchId: 'br-preview',
          roleName: 'neondb_owner',
        },
        onePassword: { itemId: 'op-item-1', field: 'auth_database_url' },
      },
    ],
    secrets: [
      {
        name: 'app-client-secret-preview',
        type: 'idp-client',
        byteLength: 32,
        oidcClientId: 'web-app',
        idpDatabase: 'auth',
        onePassword: { itemId: 'op-item-2', field: 'app_client_secret' },
        environments: ['preview'],
      },
    ],
    ...overrides,
  }
}

function makeAdapters(opts: {
  dbSecret?: string | null
  connectionUri?: string
} = {}): Adapters {
  const database: DatabaseProvider = {
    resetRolePassword: vi.fn(),
    getConnectionUri: vi.fn(async () => opts.connectionUri ?? 'postgres://user:pass@host/db'),
  }
  const idpDatabase: IdpDatabaseWriter = {
    readOidcClientSecret: vi.fn(async () => opts.dbSecret !== undefined ? opts.dbSecret : 'old-secret'),
    updateOidcClientSecret: vi.fn(),
    clearPreviousOidcClientSecret: vi.fn(),
  }
  return {
    secrets: {
      canResolve: () => false,
      resolve: vi.fn(),
      write: vi.fn(),
    },
    database,
    idpDatabase,
  }
}

function mockReadSecret(value: string): SecretReader {
  return vi.fn(async () => value)
}

describe('reconcileOidcClients', () => {
  it('returns empty array when no idp-client secrets match the environment', async () => {
    const config = makeRotationConfig()
    const adapters = makeAdapters()
    const reader = mockReadSecret('secret')

    const results = await reconcileOidcClients(config, 'production', adapters, reader)

    expect(results).toEqual([])
  })

  it('reports ok when DB secret matches 1Password value', async () => {
    const reader = mockReadSecret('current-secret')
    const adapters = makeAdapters({ dbSecret: 'current-secret' })
    const config = makeRotationConfig()

    const results = await reconcileOidcClients(config, 'preview', adapters, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('ok')
    expect(results[0].clientId).toBe('web-app')
    expect(adapters.idpDatabase!.updateOidcClientSecret).not.toHaveBeenCalled()
  })

  it('updates DB when secret differs from 1Password value', async () => {
    const reader = mockReadSecret('new-rotated-secret')
    const adapters = makeAdapters({ dbSecret: 'old-stale-secret' })
    const config = makeRotationConfig()

    const results = await reconcileOidcClients(config, 'preview', adapters, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('updated')
    expect(adapters.idpDatabase!.updateOidcClientSecret).toHaveBeenCalledWith(
      'postgres://user:pass@host/db',
      'web-app',
      'new-rotated-secret',
    )
  })

  it('reports not-found when client is missing from DB', async () => {
    const reader = mockReadSecret('some-secret')
    const adapters = makeAdapters({ dbSecret: null })
    const config = makeRotationConfig()

    const results = await reconcileOidcClients(config, 'preview', adapters, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('not-found')
    expect(results[0].error).toContain('not found in database')
  })

  it('reports error when database config not found in rotation.yaml', async () => {
    const config = makeRotationConfig({ databases: [] })
    const adapters = makeAdapters()
    const reader = mockReadSecret('secret')

    const results = await reconcileOidcClients(config, 'preview', adapters, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('error')
    expect(results[0].error).toContain('database config "auth" not found')
  })

  it('reports error when onePassword config is missing', async () => {
    const config = makeRotationConfig()
    config.secrets[0].onePassword = undefined
    const adapters = makeAdapters()
    const reader = mockReadSecret('secret')

    const results = await reconcileOidcClients(config, 'preview', adapters, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('error')
    expect(results[0].error).toContain('no onePassword config')
  })

  it('skips when database adapters are not available', async () => {
    const config = makeRotationConfig()
    const adapters: Adapters = {
      secrets: { canResolve: () => false, resolve: vi.fn(), write: vi.fn() },
    }
    const reader = mockReadSecret('secret')

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const results = await reconcileOidcClients(config, 'preview', adapters, reader)
    warnSpy.mockRestore()

    expect(results).toEqual([])
  })

  it('uses preview branch when env is preview', async () => {
    const reader = mockReadSecret('secret')
    const adapters = makeAdapters({ dbSecret: 'secret' })
    const config = makeRotationConfig()

    await reconcileOidcClients(config, 'preview', adapters, reader)

    expect(adapters.database!.getConnectionUri).toHaveBeenCalledWith(
      'neon-proj-1', 'br-preview', 'neondb_owner',
    )
  })

  it('uses production branch when env is production', async () => {
    const reader = mockReadSecret('secret')
    const config = makeRotationConfig()
    config.secrets[0].environments = ['production']
    const adapters = makeAdapters({ dbSecret: 'secret' })

    await reconcileOidcClients(config, 'production', adapters, reader)

    expect(adapters.database!.getConnectionUri).toHaveBeenCalledWith(
      'neon-proj-1', 'br-prod', 'neondb_owner',
    )
  })

  it('uses the neon.branches entry of another environment', async () => {
    const reader: SecretReader = vi.fn(async () => 'new-secret')
    const config = makeRotationConfig()
    config.databases[0].neon = { projectId: 'neon-proj-1', branches: { live: 'br-live', preview: 'br-preview' }, roleName: 'neondb_owner' }
    config.secrets[0].environments = ['live']
    const adapters = makeAdapters({ dbSecret: 'old-secret' })

    const results = await reconcileOidcClients(config, 'live', adapters, reader)

    expect(results.map((r) => r.status)).toEqual(['updated'])
    expect(adapters.database!.getConnectionUri).toHaveBeenCalledWith('neon-proj-1', 'br-live', 'neondb_owner')
    expect(reader).toHaveBeenCalledWith('op-item-2', 'app_client_secret')
  })

  it('never falls back to the production branch: an environment without a branch is an error, and nothing is read or written', async () => {
    const reader: SecretReader = vi.fn(async () => 'new-secret')
    const config = makeRotationConfig()
    config.secrets[0].environments = ['preview', 'staging']
    const adapters = makeAdapters({ dbSecret: 'old-secret' })

    const results = await reconcileOidcClients(config, 'staging', adapters, reader)

    expect(results).toEqual([{
      clientId: 'web-app',
      secretName: 'app-client-secret-preview',
      status: 'error',
      error: 'database "auth" has no Neon branch for "staging"',
    }])
    expect(reader).not.toHaveBeenCalled()
    expect(adapters.database!.getConnectionUri).not.toHaveBeenCalled()
    expect(adapters.idpDatabase!.readOidcClientSecret).not.toHaveBeenCalled()
    expect(adapters.idpDatabase!.updateOidcClientSecret).not.toHaveBeenCalled()
  })

  it('reports the other clients when one has no branch for the environment', async () => {
    const reader: SecretReader = vi.fn(async () => 'secret')
    const config = makeRotationConfig()
    config.databases.push({
      name: 'other',
      neon: { projectId: 'neon-proj-2', productionBranchId: 'br-other-prod', branches: { staging: 'br-other-prod' }, roleName: 'neondb_owner' },
      onePassword: { itemId: 'op-item-3', field: 'other_database_url' },
    })
    config.secrets[0].environments = ['staging']
    config.secrets.push({ ...config.secrets[0], name: 'other-client-secret', oidcClientId: 'other-app', idpDatabase: 'other' })
    const adapters = makeAdapters({ dbSecret: 'secret' })

    const results = await reconcileOidcClients(config, 'staging', adapters, reader)

    expect(results.map((r) => `${r.secretName} ${r.status}`)).toEqual(['app-client-secret-preview error', 'other-client-secret ok'])
    expect(adapters.database!.getConnectionUri).toHaveBeenCalledTimes(1)
    expect(adapters.database!.getConnectionUri).toHaveBeenCalledWith('neon-proj-2', 'br-other-prod', 'neondb_owner')
  })

  it('appends _preview to 1Password field for preview env', async () => {
    const reader: SecretReader = vi.fn(async () => 'secret')
    const adapters = makeAdapters({ dbSecret: 'secret' })
    const config = makeRotationConfig()

    await reconcileOidcClients(config, 'preview', adapters, reader)

    expect(reader).toHaveBeenCalledWith('op-item-2', 'app_client_secret_preview')
  })

  it('uses base field name for production env', async () => {
    const reader: SecretReader = vi.fn(async () => 'secret')
    const config = makeRotationConfig()
    config.secrets[0].environments = ['production']
    const adapters = makeAdapters({ dbSecret: 'secret' })

    await reconcileOidcClients(config, 'production', adapters, reader)

    expect(reader).toHaveBeenCalledWith('op-item-2', 'app_client_secret')
  })

  it('reports error when readSecret fails', async () => {
    const reader: SecretReader = vi.fn(async () => { throw new Error('op not found') })
    const adapters = makeAdapters()
    const config = makeRotationConfig()

    const results = await reconcileOidcClients(config, 'preview', adapters, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('error')
    expect(results[0].error).toContain('failed to resolve 1Password value')
  })

  it('reports error when getConnectionUri fails', async () => {
    const reader = mockReadSecret('secret')
    const adapters = makeAdapters()
    vi.mocked(adapters.database!.getConnectionUri).mockRejectedValue(new Error('neon api down'))
    const config = makeRotationConfig()

    const results = await reconcileOidcClients(config, 'preview', adapters, reader)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('error')
    expect(results[0].error).toContain('failed to get DB connection URI')
  })
})

describe('storedSecretMatches', () => {
  it('is true when the database holds the value 1Password has', () => {
    expect(storedSecretMatches('current-secret', 'current-secret')).toBe(true)
  })

  it('is false for any other value', () => {
    expect(storedSecretMatches('old-secret', 'new-secret')).toBe(false)
    expect(storedSecretMatches('current-secret ', 'current-secret')).toBe(false)
    expect(storedSecretMatches('CURRENT-SECRET', 'current-secret')).toBe(false)
    expect(storedSecretMatches('', 'current-secret')).toBe(false)
  })

  it('takes the storage mode as a third argument, and plaintext is the default', () => {
    expect(storedSecretMatches('current-secret', 'current-secret', 'plaintext')).toBe(true)
    expect(storedSecretMatches('old-secret', 'new-secret', 'plaintext')).toBe(false)
  })

  it('refuses a storage mode it does not know, and so never calls two values equal by mistake', () => {
    expect(() => storedSecretMatches('same', 'same', 'rot13' as never)).toThrow('unknown secret storage "rot13"')
  })
})

describe('lookUpOidcClient', () => {
  const config = makeRotationConfig()
  const secret = config.secrets[0] as IdpClientSecret

  function lookUp(adapters: Adapters, reader: SecretReader) {
    return lookUpOidcClient(config, secret, 'preview', { database: adapters.database!, idpDatabase: adapters.idpDatabase! }, reader)
  }

  it('says where the client is and that the database has the value of 1Password', async () => {
    const found = await lookUp(makeAdapters({ dbSecret: 'current-secret' }), mockReadSecret('current-secret'))
    expect(found).toEqual({ found: true, connectionUri: 'postgres://user:pass@host/db', expectedValue: 'current-secret', inSync: true })
  })

  it('says that the database has another value', async () => {
    const found = await lookUp(makeAdapters({ dbSecret: 'old-secret' }), mockReadSecret('new-secret'))
    expect(found).toMatchObject({ found: true, inSync: false, expectedValue: 'new-secret' })
  })

  it('reports a client that is missing from the database, and writes nothing', async () => {
    const adapters = makeAdapters({ dbSecret: null })
    const found = await lookUp(adapters, mockReadSecret('secret'))
    expect(found).toEqual({ found: false, status: 'not-found', error: 'oidc client "web-app" not found in database' })
    expect(adapters.idpDatabase!.updateOidcClientSecret).not.toHaveBeenCalled()
    expect(adapters.idpDatabase!.clearPreviousOidcClientSecret).not.toHaveBeenCalled()
  })

  it('reports a read of the database that fails', async () => {
    const adapters = makeAdapters()
    vi.mocked(adapters.idpDatabase!.readOidcClientSecret).mockRejectedValue(new Error('connection reset'))
    const found = await lookUp(adapters, mockReadSecret('secret'))
    expect(found).toEqual({ found: false, status: 'error', error: 'database operation failed: Error: connection reset' })
  })
})

describe('reconcileOidcClients: a failed write', () => {
  it('is reported as an error on that client', async () => {
    const adapters = makeAdapters({ dbSecret: 'old-secret' })
    vi.mocked(adapters.idpDatabase!.updateOidcClientSecret).mockRejectedValue(new Error('connection reset'))

    const results = await reconcileOidcClients(makeRotationConfig(), 'preview', adapters, mockReadSecret('new-secret'))

    expect(results).toEqual([{
      clientId: 'web-app',
      secretName: 'app-client-secret-preview',
      status: 'error',
      error: 'database operation failed: Error: connection reset',
    }])
  })

  it('never clears the previous client secret', async () => {
    const adapters = makeAdapters({ dbSecret: 'old-secret' })
    await reconcileOidcClients(makeRotationConfig(), 'preview', adapters, mockReadSecret('new-secret'))
    await reconcileOidcClients(makeRotationConfig(), 'preview', makeAdapters({ dbSecret: 'new-secret' }), mockReadSecret('new-secret'))
    expect(adapters.idpDatabase!.clearPreviousOidcClientSecret).not.toHaveBeenCalled()
  })
})
