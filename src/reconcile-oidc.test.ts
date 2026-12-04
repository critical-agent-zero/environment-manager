import { describe, it, expect, vi } from 'vitest'
import { createHash } from 'node:crypto'
import {
  hashClientSecret, lookUpOidcClient, reconcileOidcClients, storedSecretMatches, type IdpClientSecret, type SecretReader,
} from './reconcile-oidc.js'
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

  it('says so when a secret that is compared as plaintext has a digest in the database', async () => {
    const stored = `sha256:${createHash('sha256').update('current-secret', 'utf8').digest('hex')}`
    const found = await lookUp(makeAdapters({ dbSecret: stored }), mockReadSecret('current-secret'))
    expect(found).toEqual({
      found: true, connectionUri: 'postgres://user:pass@host/db', expectedValue: 'current-secret', inSync: false, digestAsPlaintext: true,
    })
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

// ---------------------------------------------------------------------------
// secretStorage: sha256. The database keeps `sha256:<hex>` and never the
// value itself.
// ---------------------------------------------------------------------------

const digest = (value: string): string => `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`

describe('hashClientSecret', () => {
  it('is sha256: and the lowercase hex SHA-256 of the UTF-8 bytes', () => {
    expect(hashClientSecret('abc')).toBe('sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(hashClientSecret('')).toBe('sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(hashClientSecret('é')).toBe(`sha256:${createHash('sha256').update(Buffer.from([0xc3, 0xa9])).digest('hex')}`)
    expect(hashClientSecret('abc')).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
})

describe('storedSecretMatches with sha256', () => {
  // A generated secret is 64 hex characters, like a digest: the prefix tells them apart.
  const SECRET = 'a'.repeat(64)

  it('is true when the database holds the digest of the value 1Password has', () => {
    expect(storedSecretMatches(digest(SECRET), SECRET, 'sha256')).toBe(true)
  })

  it('is false for the digest of another value', () => {
    expect(storedSecretMatches(digest('b'.repeat(64)), SECRET, 'sha256')).toBe(false)
  })

  it('compares a stored value without the prefix as plaintext: one that is not hashed yet', () => {
    expect(storedSecretMatches(SECRET, SECRET, 'sha256')).toBe(true)
    expect(storedSecretMatches('b'.repeat(64), SECRET, 'sha256')).toBe(false)
  })

  it('does not take a bare digest, or one in another spelling, for the stored form', () => {
    const bare = digest(SECRET).slice('sha256:'.length)
    expect(storedSecretMatches(bare, SECRET, 'sha256')).toBe(false)
    expect(storedSecretMatches(`sha256:${bare.toUpperCase()}`, SECRET, 'sha256')).toBe(false)
    expect(storedSecretMatches(`SHA256:${bare}`, SECRET, 'sha256')).toBe(false)
    expect(storedSecretMatches(`${digest(SECRET)} `, SECRET, 'sha256')).toBe(false)
  })

  it('never hashes in plaintext mode: a stored digest is then just another value', () => {
    expect(storedSecretMatches(digest(SECRET), SECRET, 'plaintext')).toBe(false)
    expect(storedSecretMatches(digest(SECRET), SECRET)).toBe(false)
    expect(storedSecretMatches(digest(SECRET), digest(SECRET), 'plaintext')).toBe(true)
  })
})

type Row = { clientSecret: string | null; previousClientSecret: string | null }

/**
 * Adapters over one row of oidc_clients, kept in memory. The row changes as
 * the statements of the real adapter would change it.
 */
function makeRowAdapters(initial: Row | null) {
  const state: { row: Row | null } = { row: initial && { ...initial } }
  const same = (a: Row, b: Row) => a.clientSecret === b.clientSecret && a.previousClientSecret === b.previousClientSecret
  const idpDatabase = {
    readOidcClientSecret: vi.fn(async () => state.row?.clientSecret ?? null),
    updateOidcClientSecret: vi.fn(async (_uri: string, _id: string, value: string) => {
      if (!state.row) throw new Error('oidc client not found')
      state.row = { clientSecret: value, previousClientSecret: state.row.clientSecret }
    }),
    clearPreviousOidcClientSecret: vi.fn(async () => {
      if (state.row) state.row.previousClientSecret = null
    }),
    readOidcClientSecrets: vi.fn(async () => state.row && { ...state.row }),
    replaceOidcClientSecrets: vi.fn(async (_uri: string, _id: string, from: Row, to: Row) => {
      if (!state.row || !same(state.row, from)) throw new Error('the row is not as it was read')
      state.row = { ...to }
    }),
  }
  const adapters: Adapters = {
    secrets: { canResolve: () => false, resolve: vi.fn(), write: vi.fn() },
    database: { resetRolePassword: vi.fn(), getConnectionUri: vi.fn(async () => 'postgres://user:pass@host/db') },
    idpDatabase,
  }
  return { adapters, idpDatabase, row: () => state.row }
}

function sha256Config(): RotationConfig {
  const config = makeRotationConfig()
  config.secrets[0].secretStorage = 'sha256'
  return config
}

describe('reconcileOidcClients with secretStorage: sha256', () => {
  const CURRENT = 'current-secret-value'
  const OLD = 'old-secret-value'
  const NEW = 'new-secret-value'
  const client = { clientId: 'web-app', secretName: 'app-client-secret-preview' }

  const reconcile = (adapters: Adapters, value: string, options: { dryRun?: boolean } = {}) =>
    reconcileOidcClients(sha256Config(), 'preview', adapters, mockReadSecret(value), options)

  it('is in sync when client_secret is the digest of the 1Password value, and writes nothing', async () => {
    const db = makeRowAdapters({ clientSecret: digest(CURRENT), previousClientSecret: digest(OLD) })

    expect(await reconcile(db.adapters, CURRENT)).toEqual([{ ...client, status: 'ok' }])
    expect(await reconcile(db.adapters, CURRENT, { dryRun: true })).toEqual([{ ...client, status: 'ok' }])

    expect(db.idpDatabase.updateOidcClientSecret).not.toHaveBeenCalled()
    expect(db.idpDatabase.replaceOidcClientSecrets).not.toHaveBeenCalled()
    // Both columns are read in one statement: the other read is not used.
    expect(db.idpDatabase.readOidcClientSecret).not.toHaveBeenCalled()
  })

  it('is in sync with no previous value at all', async () => {
    const db = makeRowAdapters({ clientSecret: digest(CURRENT), previousClientSecret: null })
    expect(await reconcile(db.adapters, CURRENT)).toEqual([{ ...client, status: 'ok' }])
    expect(db.row()).toEqual({ clientSecret: digest(CURRENT), previousClientSecret: null })
  })

  describe('the conversion of values that are not hashed yet', () => {
    it('a preview reports it for each column that holds plaintext, and writes nothing', async () => {
      const before = { clientSecret: CURRENT, previousClientSecret: OLD }
      const db = makeRowAdapters(before)

      expect(await reconcile(db.adapters, CURRENT, { dryRun: true })).toEqual([
        { ...client, status: 'unhashed', unhashedColumns: ['client_secret', 'previous_client_secret'] },
      ])
      expect(db.row()).toEqual(before)
      expect(db.idpDatabase.replaceOidcClientSecrets).not.toHaveBeenCalled()
      expect(db.idpDatabase.updateOidcClientSecret).not.toHaveBeenCalled()
    })

    it('--apply hashes both columns in place: nothing moves to previous_client_secret', async () => {
      const db = makeRowAdapters({ clientSecret: CURRENT, previousClientSecret: OLD })

      expect(await reconcile(db.adapters, CURRENT)).toEqual([
        { ...client, status: 'hashed', unhashedColumns: ['client_secret', 'previous_client_secret'] },
      ])
      expect(db.row()).toEqual({ clientSecret: digest(CURRENT), previousClientSecret: digest(OLD) })
      // One statement, which names the row as it was read; the update that shifts a value is not used.
      expect(db.idpDatabase.replaceOidcClientSecrets).toHaveBeenCalledExactlyOnceWith(
        'postgres://user:pass@host/db',
        'web-app',
        { clientSecret: CURRENT, previousClientSecret: OLD },
        { clientSecret: digest(CURRENT), previousClientSecret: digest(OLD) },
      )
      expect(db.idpDatabase.updateOidcClientSecret).not.toHaveBeenCalled()

      // The next run finds nothing to do.
      expect(await reconcile(db.adapters, CURRENT)).toEqual([{ ...client, status: 'ok' }])
      expect(db.idpDatabase.replaceOidcClientSecrets).toHaveBeenCalledTimes(1)
    })

    it('leaves a NULL previous_client_secret NULL', async () => {
      const db = makeRowAdapters({ clientSecret: CURRENT, previousClientSecret: null })
      expect(await reconcile(db.adapters, CURRENT)).toEqual([{ ...client, status: 'hashed', unhashedColumns: ['client_secret'] }])
      expect(db.row()).toEqual({ clientSecret: digest(CURRENT), previousClientSecret: null })
    })

    it('hashes a previous value on its own when client_secret is hashed already', async () => {
      const db = makeRowAdapters({ clientSecret: digest(CURRENT), previousClientSecret: OLD })
      expect(await reconcile(db.adapters, CURRENT, { dryRun: true })).toEqual([
        { ...client, status: 'unhashed', unhashedColumns: ['previous_client_secret'] },
      ])
      expect(await reconcile(db.adapters, CURRENT)).toEqual([
        { ...client, status: 'hashed', unhashedColumns: ['previous_client_secret'] },
      ])
      expect(db.row()).toEqual({ clientSecret: digest(CURRENT), previousClientSecret: digest(OLD) })
    })

    it('never hashes a value that has the prefix a second time', async () => {
      const db = makeRowAdapters({ clientSecret: CURRENT, previousClientSecret: digest(OLD) })
      await reconcile(db.adapters, CURRENT)
      expect(db.row()).toEqual({ clientSecret: digest(CURRENT), previousClientSecret: digest(OLD) })
    })

    it('reports a row that changed since it was read, and does not go on to anything else', async () => {
      const db = makeRowAdapters({ clientSecret: CURRENT, previousClientSecret: OLD })
      db.idpDatabase.replaceOidcClientSecrets.mockRejectedValue(new Error('the row is not as it was read'))

      expect(await reconcile(db.adapters, CURRENT)).toEqual([
        { ...client, status: 'error', error: 'database operation failed: Error: the row is not as it was read' },
      ])
      expect(db.row()).toEqual({ clientSecret: CURRENT, previousClientSecret: OLD })
      expect(db.idpDatabase.updateOidcClientSecret).not.toHaveBeenCalled()
    })
  })

  describe('a value that differs from 1Password', () => {
    it('a preview reports drift and writes nothing', async () => {
      const before = { clientSecret: digest(OLD), previousClientSecret: null }
      const db = makeRowAdapters(before)
      expect(await reconcile(db.adapters, NEW, { dryRun: true })).toEqual([{ ...client, status: 'drift' }])
      expect(db.row()).toEqual(before)
    })

    it('a rotation stores the new digest and moves the old digest to previous_client_secret', async () => {
      const db = makeRowAdapters({ clientSecret: digest(CURRENT), previousClientSecret: digest(OLD) })

      expect(await reconcile(db.adapters, NEW)).toEqual([{ ...client, status: 'updated' }])

      expect(db.row()).toEqual({ clientSecret: digest(NEW), previousClientSecret: digest(CURRENT) })
      // The statement of a plaintext update, given the digest: the value itself is never sent.
      expect(db.idpDatabase.updateOidcClientSecret).toHaveBeenCalledExactlyOnceWith('postgres://user:pass@host/db', 'web-app', digest(NEW))
      expect(db.idpDatabase.replaceOidcClientSecrets).not.toHaveBeenCalled()
    })

    it('with a plaintext client_secret: stores the new digest, and the digest of the old value beside it, in one statement', async () => {
      const db = makeRowAdapters({ clientSecret: CURRENT, previousClientSecret: OLD })

      expect(await reconcile(db.adapters, NEW, { dryRun: true })).toEqual([{ ...client, status: 'drift' }])
      expect(await reconcile(db.adapters, NEW)).toEqual([{ ...client, status: 'updated' }])

      // The old plaintext is not shifted into previous_client_secret: its digest is.
      expect(db.row()).toEqual({ clientSecret: digest(NEW), previousClientSecret: digest(CURRENT) })
      expect(db.idpDatabase.replaceOidcClientSecrets).toHaveBeenCalledExactlyOnceWith(
        'postgres://user:pass@host/db',
        'web-app',
        { clientSecret: CURRENT, previousClientSecret: OLD },
        { clientSecret: digest(NEW), previousClientSecret: digest(CURRENT) },
      )
      expect(db.idpDatabase.updateOidcClientSecret).not.toHaveBeenCalled()
      expect(await reconcile(db.adapters, NEW)).toEqual([{ ...client, status: 'ok' }])
    })

    it('with a plaintext previous value only: the update replaces it with the old digest', async () => {
      const db = makeRowAdapters({ clientSecret: digest(CURRENT), previousClientSecret: OLD })
      expect(await reconcile(db.adapters, NEW)).toEqual([{ ...client, status: 'updated' }])
      expect(db.row()).toEqual({ clientSecret: digest(NEW), previousClientSecret: digest(CURRENT) })
    })

    it('reports a write the database refuses', async () => {
      const db = makeRowAdapters({ clientSecret: digest(CURRENT), previousClientSecret: null })
      db.idpDatabase.updateOidcClientSecret.mockRejectedValue(new Error('connection reset'))
      expect(await reconcile(db.adapters, NEW)).toEqual([
        { ...client, status: 'error', error: 'database operation failed: Error: connection reset' },
      ])
    })
  })

  it('every non-null value has the prefix after --apply, whatever the columns held', async () => {
    const rows: Row[] = [
      { clientSecret: CURRENT, previousClientSecret: OLD },
      { clientSecret: CURRENT, previousClientSecret: null },
      { clientSecret: CURRENT, previousClientSecret: digest(OLD) },
      { clientSecret: digest(CURRENT), previousClientSecret: OLD },
      { clientSecret: OLD, previousClientSecret: 'older-secret-value' },
      { clientSecret: digest(OLD), previousClientSecret: 'older-secret-value' },
      { clientSecret: OLD, previousClientSecret: null },
    ]
    for (const row of rows) {
      const db = makeRowAdapters(row)
      await reconcile(db.adapters, CURRENT)
      const after = db.row()!
      expect(after.clientSecret).toBe(digest(CURRENT))
      for (const value of Object.values(after)) {
        if (value !== null) expect(value).toMatch(/^sha256:[0-9a-f]{64}$/)
      }
      expect(await reconcile(db.adapters, CURRENT, { dryRun: true })).toEqual([{ ...client, status: 'ok' }])
    }
  })

  it('reports a client that is missing from the database', async () => {
    const db = makeRowAdapters(null)
    expect(await reconcile(db.adapters, CURRENT)).toEqual([
      { ...client, status: 'not-found', error: 'oidc client "web-app" not found in database' },
    ])
  })

  it('reports a read of the database that fails', async () => {
    const db = makeRowAdapters({ clientSecret: CURRENT, previousClientSecret: null })
    db.idpDatabase.readOidcClientSecrets.mockRejectedValue(new Error('connection reset'))
    expect(await reconcile(db.adapters, CURRENT)).toEqual([
      { ...client, status: 'error', error: 'database operation failed: Error: connection reset' },
    ])
  })

  it('refuses an adapter that can neither read both columns nor replace them, and writes nothing through it', async () => {
    const adapters = makeAdapters({ dbSecret: CURRENT })
    const results = await reconcile(adapters, CURRENT)
    expect(results).toEqual([{
      ...client,
      status: 'error',
      error: 'secretStorage sha256 needs a database adapter with readOidcClientSecrets and replaceOidcClientSecrets',
    }])
    expect(adapters.idpDatabase!.readOidcClientSecret).not.toHaveBeenCalled()
    expect(adapters.idpDatabase!.updateOidcClientSecret).not.toHaveBeenCalled()
  })

  it('reports a storage mode it does not know on that client, and goes on to the next', async () => {
    const config = sha256Config()
    config.secrets[0].secretStorage = 'md5' as never
    config.secrets.push({ ...config.secrets[0], name: 'other-client-secret', oidcClientId: 'other-app', secretStorage: 'sha256' })
    const db = makeRowAdapters({ clientSecret: digest(CURRENT), previousClientSecret: null })

    const results = await reconcileOidcClients(config, 'preview', db.adapters, mockReadSecret(CURRENT))

    expect(results).toEqual([
      { ...client, status: 'error', error: 'unknown secretStorage "md5"' },
      { clientId: 'other-app', secretName: 'other-client-secret', status: 'ok' },
    ])
  })

  it.each([
    ['the digest of the secret, put there by mistake', digest(CURRENT), { clientSecret: digest(CURRENT), previousClientSecret: null }],
    ['a secret that begins with the prefix', 'sha256:not-a-digest', { clientSecret: 'sha256:not-a-digest', previousClientSecret: null }],
  ])('refuses a 1Password value with the prefix, %s, before the database is reached', async (_what, value, row) => {
    for (const dryRun of [true, false]) {
      const db = makeRowAdapters(row)

      const results = await reconcile(db.adapters, value, { dryRun })

      expect(results).toEqual([{
        ...client,
        status: 'error',
        error: 'the 1Password value begins with "sha256:", which secretStorage sha256 takes for a digest: '
          + '1Password must hold the secret itself, and a secret cannot begin that way',
      }])
      expect(db.adapters.database!.getConnectionUri).not.toHaveBeenCalled()
      expect(db.idpDatabase.readOidcClientSecrets).not.toHaveBeenCalled()
      expect(db.idpDatabase.updateOidcClientSecret).not.toHaveBeenCalled()
      expect(db.idpDatabase.replaceOidcClientSecrets).not.toHaveBeenCalled()
      expect(db.row()).toEqual(row)
    }
  })

  it('takes a 1Password value with the prefix as it is in plaintext mode', async () => {
    const db = makeRowAdapters({ clientSecret: 'old-secret', previousClientSecret: null })
    const results = await reconcileOidcClients(makeRotationConfig(), 'preview', db.adapters, mockReadSecret('sha256:not-a-digest'))
    expect(results.map((r) => r.status)).toEqual(['updated'])
    expect(db.row()).toEqual({ clientSecret: 'sha256:not-a-digest', previousClientSecret: 'old-secret' })
  })

  it('never puts a secret value or a digest in its results', async () => {
    const outcomes = [
      await reconcile(makeRowAdapters({ clientSecret: CURRENT, previousClientSecret: OLD }).adapters, CURRENT, { dryRun: true }),
      await reconcile(makeRowAdapters({ clientSecret: CURRENT, previousClientSecret: OLD }).adapters, CURRENT),
      await reconcile(makeRowAdapters({ clientSecret: CURRENT, previousClientSecret: OLD }).adapters, NEW),
      await reconcile(makeRowAdapters({ clientSecret: digest(CURRENT), previousClientSecret: digest(OLD) }).adapters, NEW),
    ]
    const text = JSON.stringify(outcomes)
    for (const value of [CURRENT, OLD, NEW, digest(CURRENT), digest(OLD), digest(NEW), 'user:pass']) {
      expect(text).not.toContain(value)
    }
  })
})

describe('reconcileOidcClients without secretStorage, or with plaintext', () => {
  it.each([[undefined], ['plaintext' as const]])('secretStorage %s: reads client_secret alone and writes the value itself', async (secretStorage) => {
    const config = makeRotationConfig()
    if (secretStorage) config.secrets[0].secretStorage = secretStorage
    const db = makeRowAdapters({ clientSecret: 'old-secret', previousClientSecret: 'older-secret' })

    const results = await reconcileOidcClients(config, 'preview', db.adapters, mockReadSecret('new-secret'))

    expect(results.map((r) => r.status)).toEqual(['updated'])
    expect(db.row()).toEqual({ clientSecret: 'new-secret', previousClientSecret: 'old-secret' })
    expect(db.idpDatabase.readOidcClientSecrets).not.toHaveBeenCalled()
    expect(db.idpDatabase.replaceOidcClientSecrets).not.toHaveBeenCalled()
  })

  it('leaves plaintext in both columns as it is when the value is in sync', async () => {
    const before = { clientSecret: 'current-secret', previousClientSecret: 'old-secret' }
    const db = makeRowAdapters(before)
    const results = await reconcileOidcClients(makeRotationConfig(), 'preview', db.adapters, mockReadSecret('current-secret'))
    expect(results.map((r) => r.status)).toEqual(['ok'])
    expect(db.row()).toEqual(before)
  })

  it('takes a digest left by sha256 for a value that differs, and writes the plaintext over it', async () => {
    const db = makeRowAdapters({ clientSecret: digest('current-secret'), previousClientSecret: null })
    const results = await reconcileOidcClients(makeRotationConfig(), 'preview', db.adapters, mockReadSecret('current-secret'))
    expect(results.map((r) => r.status)).toEqual(['updated'])
    expect(db.row()).toEqual({ clientSecret: 'current-secret', previousClientSecret: digest('current-secret') })
  })

  // `rotate` says what it rotated. A rotation.yaml from before the key, such
  // as the copy of a schedule that was not installed again, then meets a row
  // that `secretStorage: sha256` wrote.
  describe('after a rotation, a digest under an entry with no secretStorage', () => {
    const client = { clientId: 'web-app', secretName: 'app-client-secret-preview' }
    const HASHED = { clientSecret: digest('current-secret'), previousClientSecret: digest('old-secret') }
    const OVERWRITTEN = { clientSecret: 'current-secret', previousClientSecret: digest('current-secret') }
    /** The run rotated something else. */
    const another = new Set(['session-secret'])

    const reconcile = (
      db: ReturnType<typeof makeRowAdapters>,
      options: { dryRun?: boolean; rotated?: ReadonlySet<string> },
      config = makeRotationConfig(),
    ) => reconcileOidcClients(config, 'preview', db.adapters, mockReadSecret('current-secret'), options)

    it.each([[false], [true]])('is left as it is when the run did not rotate that secret (dryRun %s)', async (dryRun) => {
      const db = makeRowAdapters(HASHED)

      expect(await reconcile(db, { dryRun, rotated: another })).toEqual([{ ...client, status: 'digest-kept' }])

      expect(db.row()).toEqual(HASHED)
      expect(db.idpDatabase.updateOidcClientSecret).not.toHaveBeenCalled()
      expect(db.idpDatabase.replaceOidcClientSecrets).not.toHaveBeenCalled()
      // Read as a plaintext client is: the one column, once.
      expect(db.idpDatabase.readOidcClientSecret).toHaveBeenCalledTimes(1)
      expect(db.idpDatabase.readOidcClientSecrets).not.toHaveBeenCalled()
    })

    it('is left as it is by a run that rotated nothing', async () => {
      const db = makeRowAdapters(HASHED)
      expect(await reconcile(db, { rotated: new Set() })).toEqual([{ ...client, status: 'digest-kept' }])
      expect(db.row()).toEqual(HASHED)
    })

    it('is overwritten as before when the run rotated that very secret', async () => {
      const db = makeRowAdapters(HASHED)
      expect(await reconcile(db, { rotated: new Set(['session-secret', 'app-client-secret-preview']) })).toEqual([{ ...client, status: 'updated' }])
      expect(db.row()).toEqual(OVERWRITTEN)
    })

    it('is overwritten as before with an explicit secretStorage: plaintext', async () => {
      const config = makeRotationConfig()
      config.secrets[0].secretStorage = 'plaintext'
      const db = makeRowAdapters(HASHED)
      expect(await reconcile(db, { rotated: another }, config)).toEqual([{ ...client, status: 'updated' }])
      expect(db.row()).toEqual(OVERWRITTEN)
    })

    it('is overwritten as before when nothing says what was rotated, as in sync', async () => {
      const db = makeRowAdapters(HASHED)
      expect(await reconcile(db, { dryRun: true })).toEqual([{ ...client, status: 'drift' }])
      expect(await reconcile(db, {})).toEqual([{ ...client, status: 'updated' }])
      expect(db.row()).toEqual(OVERWRITTEN)
    })

    it('a stored value that is not a digest is updated as before', async () => {
      const db = makeRowAdapters({ clientSecret: 'old-secret', previousClientSecret: 'older-secret' })
      expect(await reconcile(db, { dryRun: true, rotated: another })).toEqual([{ ...client, status: 'drift' }])
      expect(await reconcile(db, { rotated: another })).toEqual([{ ...client, status: 'updated' }])
      expect(db.row()).toEqual({ clientSecret: 'current-secret', previousClientSecret: 'old-secret' })
    })

    it('a stored value that is the 1Password value is in sync as before', async () => {
      const db = makeRowAdapters({ clientSecret: 'current-secret', previousClientSecret: digest('old-secret') })
      expect(await reconcile(db, { rotated: another })).toEqual([{ ...client, status: 'ok' }])
    })

    it('with secretStorage: sha256 the row is compared as a digest, as before', async () => {
      const db = makeRowAdapters(HASHED)
      expect(await reconcile(db, { rotated: another }, sha256Config())).toEqual([{ ...client, status: 'ok' }])
      expect(db.row()).toEqual(HASHED)
    })

    it('the other clients of the run are reconciled as before', async () => {
      const config = makeRotationConfig()
      config.secrets.push({ ...config.secrets[0], name: 'other-client-secret', oidcClientId: 'other-app' })
      const db = makeRowAdapters(HASHED)
      // One row stands in for both clients: the first is left alone, so the second finds the same digest.
      const results = await reconcileOidcClients(config, 'preview', db.adapters, mockReadSecret('current-secret'), { rotated: new Set(['other-client-secret']) })
      expect(results).toEqual([
        { ...client, status: 'digest-kept' },
        { clientId: 'other-app', secretName: 'other-client-secret', status: 'updated' },
      ])
    })

    it('never puts a secret value or a digest in its result', async () => {
      const text = JSON.stringify(await reconcile(makeRowAdapters(HASHED), { rotated: another }))
      for (const value of ['current-secret', 'old-secret', 'sha256:', 'user:pass']) expect(text).not.toContain(value)
    })
  })
})

describe('lookUpOidcClient with secretStorage: sha256', () => {
  const config = sha256Config()
  const secret = config.secrets[0] as IdpClientSecret

  function lookUp(adapters: Adapters, value: string) {
    return lookUpOidcClient(config, secret, 'preview', { database: adapters.database!, idpDatabase: adapters.idpDatabase! }, mockReadSecret(value))
  }

  it('is in sync for a stored digest, and says what both columns hold', async () => {
    const stored = { clientSecret: digest('current-secret'), previousClientSecret: digest('old-secret') }
    expect(await lookUp(makeRowAdapters(stored).adapters, 'current-secret')).toEqual({
      found: true, connectionUri: 'postgres://user:pass@host/db', expectedValue: 'current-secret', inSync: true, stored,
    })
  })

  it('is in sync for a plaintext that is not hashed yet, and not for a real difference', async () => {
    const plain = makeRowAdapters({ clientSecret: 'current-secret', previousClientSecret: null }).adapters
    expect(await lookUp(plain, 'current-secret')).toMatchObject({ found: true, inSync: true })
    expect(await lookUp(plain, 'new-secret')).toMatchObject({ found: true, inSync: false })
    const hashed = makeRowAdapters({ clientSecret: digest('current-secret'), previousClientSecret: null }).adapters
    expect(await lookUp(hashed, 'new-secret')).toMatchObject({ found: true, inSync: false })
  })

  it('reports a row whose client_secret is NULL as a client that is missing, as in plaintext mode', async () => {
    const adapters = makeRowAdapters({ clientSecret: null, previousClientSecret: null }).adapters
    expect(await lookUp(adapters, 'secret')).toEqual({ found: false, status: 'not-found', error: 'oidc client "web-app" not found in database' })
  })
})
