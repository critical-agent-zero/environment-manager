import { describe, it, expect, vi } from 'vitest'
import { createHash } from 'node:crypto'
import {
  clearPreviousClientSecret,
  clearPreviousCommand,
  clearPreviousTarget,
  findIdpClientSecret,
  keptPreviousNote,
} from './clear-previous.js'
import type { IdpClientSecret, SecretReader } from './reconcile-oidc.js'
import type { Adapters, DatabaseProvider, IdpDatabaseWriter, RotationConfig } from './types.js'

const CURRENT = 'current-client-secret-value'
const OLD = 'old-client-secret-value'

function makeConfig(): RotationConfig {
  return {
    databases: [
      {
        name: 'main',
        neon: { projectId: 'proj-main', productionBranchId: 'br-prod', previewBranchId: 'br-preview', roleName: 'app_user' },
        onePassword: { itemId: 'main-item', field: 'connection_string' },
      },
    ],
    secrets: [
      {
        name: 'web-client-secret',
        type: 'idp-client',
        oidcClientId: 'web-app',
        idpDatabase: 'main',
        onePassword: { itemId: 'oidc-item', field: 'web_client_secret' },
        environments: ['production', 'preview'],
      },
      { name: 'session-secret', type: 'random', onePassword: { itemId: 'session-item', field: 'session_secret' }, environments: ['production'] },
      {
        name: 'admin-client-secret',
        type: 'idp-client',
        oidcClientId: 'admin-app',
        idpDatabase: 'main',
        onePassword: { itemId: 'oidc-item', field: 'admin_client_secret' },
        environments: ['production'],
      },
    ],
  }
}

function makeAdapters(dbSecret: string | null = CURRENT): Adapters & { database: DatabaseProvider; idpDatabase: IdpDatabaseWriter } {
  return {
    secrets: { canResolve: () => false, resolve: vi.fn(), write: vi.fn() },
    database: {
      resetRolePassword: vi.fn(),
      getConnectionUri: vi.fn(async () => 'postgres://app_user:db-password@host/db'),
    },
    idpDatabase: {
      readOidcClientSecret: vi.fn(async () => dbSecret),
      updateOidcClientSecret: vi.fn(),
      clearPreviousOidcClientSecret: vi.fn(),
    },
  }
}

const reader = (value: string): SecretReader => vi.fn(async () => value)

/** Nothing in the database was changed. */
function expectNoWrite(adapters: Adapters): void {
  expect(adapters.idpDatabase!.clearPreviousOidcClientSecret).not.toHaveBeenCalled()
  expect(adapters.idpDatabase!.updateOidcClientSecret).not.toHaveBeenCalled()
  expect(adapters.secrets.write).not.toHaveBeenCalled()
  expect(adapters.database!.resetRolePassword).not.toHaveBeenCalled()
}

describe('findIdpClientSecret', () => {
  it('finds an idp-client secret of the environment', () => {
    const found = findIdpClientSecret(makeConfig(), 'production', 'web-client-secret')
    expect(found.name).toBe('web-client-secret')
    expect(found.oidcClientId).toBe('web-app')
  })

  it('refuses a name rotation.yaml does not define, and lists the idp-client secrets there are', () => {
    expect(() => findIdpClientSecret(makeConfig(), 'production', 'web-client'))
      .toThrow('"web-client" is not a secret in rotation.yaml (idp-client secrets: web-client-secret, admin-client-secret)')
  })

  it('says so when rotation.yaml has no idp-client secret at all', () => {
    const config = makeConfig()
    config.secrets = config.secrets.filter((s) => s.type !== 'idp-client')
    expect(() => findIdpClientSecret(config, 'production', 'web-client-secret'))
      .toThrow('"web-client-secret" is not a secret in rotation.yaml (it defines no idp-client secret)')
  })

  it('refuses the name of a database', () => {
    expect(() => findIdpClientSecret(makeConfig(), 'production', 'main'))
      .toThrow('"main" is a database, not a secret')
  })

  it('refuses a secret of another type, naming the type', () => {
    expect(() => findIdpClientSecret(makeConfig(), 'production', 'session-secret'))
      .toThrow('"session-secret" is a random secret: only an idp-client secret has a previous client secret')
  })

  it('refuses a secret that does not list the environment, naming the ones it lists', () => {
    expect(() => findIdpClientSecret(makeConfig(), 'preview', 'admin-client-secret'))
      .toThrow('"admin-client-secret" is not in the environment "preview" (its environments: production)')
  })

  it('refuses a secret that lists no environment', () => {
    const config = makeConfig()
    config.secrets[0].environments = []
    expect(() => findIdpClientSecret(config, 'production', 'web-client-secret'))
      .toThrow('"web-client-secret" is not in the environment "production" (it lists none)')
  })

  it.each(['oidcClientId', 'idpDatabase'] as const)('refuses an idp-client secret without %s: it is in no database', (key) => {
    const config = makeConfig()
    delete config.secrets[0][key]
    expect(() => findIdpClientSecret(config, 'production', 'web-client-secret'))
      .toThrow(`"web-client-secret" has no ${key}, so no database holds a client secret for it`)
  })
})

describe('clearPreviousTarget: what rotate --clear-previous will clear', () => {
  it('is the idp-client secret --secret names', () => {
    expect(clearPreviousTarget(makeConfig(), 'production', { secret: 'web-client-secret' }).oidcClientId).toBe('web-app')
  })

  it('is refused with --skip-sync, which leaves out the write the clear waits for', () => {
    expect(() => clearPreviousTarget(makeConfig(), 'production', { secret: 'web-client-secret', skipSync: true }))
      .toThrow('--clear-previous cannot be combined with --skip-sync')
  })

  it('needs --secret', () => {
    expect(() => clearPreviousTarget(makeConfig(), 'production', {}))
      .toThrow('--clear-previous needs --secret <name>')
  })

  it('refuses a secret that is not idp-client, or not in the environment', () => {
    expect(() => clearPreviousTarget(makeConfig(), 'production', { secret: 'session-secret' })).toThrow('only an idp-client secret')
    expect(() => clearPreviousTarget(makeConfig(), 'preview', { secret: 'admin-client-secret' })).toThrow('is not in the environment "preview"')
  })

  it('refuses a secret with skipRotation, which rotate leaves alone, and names the command that clears it', () => {
    const config = makeConfig()
    config.secrets[0].skipRotation = true
    expect(() => clearPreviousTarget(config, 'production', { secret: 'web-client-secret' }))
      .toThrow('"web-client-secret" has skipRotation set, so `rotate` does not rotate it and --clear-previous has nothing to follow. '
        + 'To clear its previous client secret, run `environment-manager clear-previous production web-client-secret --apply`')
  })
})

describe('clearPreviousClientSecret', () => {
  const target = (config: RotationConfig, name = 'web-client-secret', env = 'production'): IdpClientSecret =>
    findIdpClientSecret(config, env, name)

  describe('a preview', () => {
    it('reports what --apply would clear and writes nothing', async () => {
      const config = makeConfig()
      const adapters = makeAdapters(CURRENT)

      const result = await clearPreviousClientSecret(config, 'production', target(config), adapters, reader(CURRENT))

      expect(result).toEqual({ clientId: 'web-app', secretName: 'web-client-secret', status: 'dry-run' })
      expectNoWrite(adapters)
    })

    it('is what a call without options is', async () => {
      const config = makeConfig()
      const adapters = makeAdapters(CURRENT)
      const result = await clearPreviousClientSecret(config, 'production', target(config), adapters, reader(CURRENT), {})
      expect(result.status).toBe('dry-run')
      expectNoWrite(adapters)
    })
  })

  describe('with apply', () => {
    it('clears the previous client secret of that client, and leaves client_secret alone', async () => {
      const config = makeConfig()
      const adapters = makeAdapters(CURRENT)

      const result = await clearPreviousClientSecret(config, 'production', target(config), adapters, reader(CURRENT), { apply: true })

      expect(result).toEqual({ clientId: 'web-app', secretName: 'web-client-secret', status: 'cleared' })
      expect(adapters.idpDatabase.clearPreviousOidcClientSecret).toHaveBeenCalledTimes(1)
      expect(adapters.idpDatabase.clearPreviousOidcClientSecret).toHaveBeenCalledWith('postgres://app_user:db-password@host/db', 'web-app')
      expect(adapters.idpDatabase.updateOidcClientSecret).not.toHaveBeenCalled()
      expect(adapters.secrets.write).not.toHaveBeenCalled()
    })

    it('finds the database branch and the 1Password field the way a sync does', async () => {
      const config = makeConfig()
      const adapters = makeAdapters(CURRENT)
      const read = reader(CURRENT)

      await clearPreviousClientSecret(config, 'preview', target(config, 'web-client-secret', 'preview'), adapters, read, { apply: true })

      expect(adapters.database.getConnectionUri).toHaveBeenCalledWith('proj-main', 'br-preview', 'app_user')
      expect(read).toHaveBeenCalledWith('oidc-item', 'web_client_secret_preview')
      expect(adapters.idpDatabase.readOidcClientSecret).toHaveBeenCalledWith('postgres://app_user:db-password@host/db', 'web-app')
    })

    it('uses the neon.branches entry of another environment', async () => {
      const config = makeConfig()
      config.databases[0].neon = { projectId: 'proj-main', branches: { live: 'br-live' }, roleName: 'app_user' }
      config.secrets[0].environments = ['live']
      const adapters = makeAdapters(CURRENT)

      const result = await clearPreviousClientSecret(config, 'live', target(config, 'web-client-secret', 'live'), adapters, reader(CURRENT), { apply: true })

      expect(result.status).toBe('cleared')
      expect(adapters.database.getConnectionUri).toHaveBeenCalledWith('proj-main', 'br-live', 'app_user')
    })
  })

  describe('drift between the database and 1Password', () => {
    it.each([{ apply: true }, { apply: false }])('is refused and clears nothing (%o)', async (options) => {
      const config = makeConfig()
      const adapters = makeAdapters(OLD)

      const result = await clearPreviousClientSecret(config, 'production', target(config), adapters, reader(CURRENT), options)

      expect(result.status).toBe('drift')
      expect(result.error).toBe('the client_secret in the database is not the value 1Password holds')
      expectNoWrite(adapters)
    })
  })

  describe('what cannot be cleared', () => {
    it('a client missing from the database', async () => {
      const config = makeConfig()
      const adapters = makeAdapters(null)

      const result = await clearPreviousClientSecret(config, 'production', target(config), adapters, reader(CURRENT), { apply: true })

      expect(result).toEqual({
        clientId: 'web-app',
        secretName: 'web-client-secret',
        status: 'not-found',
        error: 'oidc client "web-app" not found in database',
      })
      expectNoWrite(adapters)
    })

    it('a secret whose idpDatabase rotation.yaml does not define', async () => {
      const config = makeConfig()
      const secret = target(config)
      config.databases = []
      const adapters = makeAdapters()

      const result = await clearPreviousClientSecret(config, 'production', secret, adapters, reader(CURRENT), { apply: true })

      expect(result.status).toBe('error')
      expect(result.error).toBe('database config "main" not found in rotation.yaml')
      expectNoWrite(adapters)
    })

    it('a database with no branch for the environment: never the production branch', async () => {
      const config = makeConfig()
      config.secrets[0].environments = ['production', 'staging']
      const adapters = makeAdapters()
      const read = reader(CURRENT)

      const result = await clearPreviousClientSecret(config, 'staging', target(config, 'web-client-secret', 'staging'), adapters, read, { apply: true })

      expect(result.status).toBe('error')
      expect(result.error).toBe('database "main" has no Neon branch for "staging"')
      expect(read).not.toHaveBeenCalled()
      expect(adapters.database.getConnectionUri).not.toHaveBeenCalled()
      expectNoWrite(adapters)
    })

    it('a secret without onePassword: there is nothing to compare the database with', async () => {
      const config = makeConfig()
      delete config.secrets[0].onePassword
      const adapters = makeAdapters()

      const result = await clearPreviousClientSecret(config, 'production', target(config), adapters, reader(CURRENT), { apply: true })

      expect(result.status).toBe('error')
      expect(result.error).toBe('no onePassword config for this secret')
      expectNoWrite(adapters)
    })

    it('a 1Password value that cannot be read', async () => {
      const config = makeConfig()
      const adapters = makeAdapters()
      const failing: SecretReader = vi.fn(async () => { throw new Error('not signed in') })

      const result = await clearPreviousClientSecret(config, 'production', target(config), adapters, failing, { apply: true })

      expect(result.status).toBe('error')
      expect(result.error).toContain('failed to resolve 1Password value')
      expectNoWrite(adapters)
    })

    it('a connection string Neon does not give', async () => {
      const config = makeConfig()
      const adapters = makeAdapters()
      vi.mocked(adapters.database.getConnectionUri).mockRejectedValue(new Error('Neon API error (401): unauthorized'))

      const result = await clearPreviousClientSecret(config, 'production', target(config), adapters, reader(CURRENT), { apply: true })

      expect(result.status).toBe('error')
      expect(result.error).toContain('failed to get DB connection URI')
      expectNoWrite(adapters)
    })

    it('a database read that fails', async () => {
      const config = makeConfig()
      const adapters = makeAdapters()
      vi.mocked(adapters.idpDatabase.readOidcClientSecret).mockRejectedValue(new Error('connection reset'))

      const result = await clearPreviousClientSecret(config, 'production', target(config), adapters, reader(CURRENT), { apply: true })

      expect(result.status).toBe('error')
      expect(result.error).toContain('database operation failed')
      expectNoWrite(adapters)
    })

    it('a clear the database refuses, such as a column that does not allow NULL', async () => {
      const config = makeConfig()
      const adapters = makeAdapters(CURRENT)
      vi.mocked(adapters.idpDatabase.clearPreviousOidcClientSecret)
        .mockRejectedValue(new Error('null value in column "previous_client_secret" violates not-null constraint'))

      const result = await clearPreviousClientSecret(config, 'production', target(config), adapters, reader(CURRENT), { apply: true })

      expect(result.status).toBe('error')
      expect(result.error).toBe('database operation failed: Error: null value in column "previous_client_secret" violates not-null constraint')
    })

    it('anything, without the database adapters', async () => {
      const config = makeConfig()
      const adapters: Adapters = { secrets: { canResolve: () => false, resolve: vi.fn(), write: vi.fn() } }
      const read = reader(CURRENT)

      const result = await clearPreviousClientSecret(config, 'production', target(config), adapters, read, { apply: true })

      expect(result.status).toBe('error')
      expect(result.error).toBe('database adapters not available')
      expect(read).not.toHaveBeenCalled()
    })
  })

  it('never puts a secret value or the connection string in its result', async () => {
    const config = makeConfig()
    const outcomes = [
      await clearPreviousClientSecret(config, 'production', target(config), makeAdapters(CURRENT), reader(CURRENT)),
      await clearPreviousClientSecret(config, 'production', target(config), makeAdapters(CURRENT), reader(CURRENT), { apply: true }),
      await clearPreviousClientSecret(config, 'production', target(config), makeAdapters(OLD), reader(CURRENT), { apply: true }),
      await clearPreviousClientSecret(config, 'production', target(config), makeAdapters(null), reader(CURRENT), { apply: true }),
    ]
    const text = JSON.stringify(outcomes)
    expect(text).not.toContain(CURRENT)
    expect(text).not.toContain(OLD)
    expect(text).not.toContain('db-password')
  })
})

describe('the command that clears', () => {
  it('names the environment and the secret, with --apply', () => {
    expect(clearPreviousCommand('production', 'web-client-secret')).toBe('environment-manager clear-previous production web-client-secret --apply')
  })

  it('quotes a name the shell would split or expand', () => {
    expect(clearPreviousCommand('production', 'web client')).toBe("environment-manager clear-previous production 'web client' --apply")
    expect(clearPreviousCommand('production', "it's")).toBe("environment-manager clear-previous production 'it'\\''s' --apply")
    expect(clearPreviousCommand('production', '$(id)')).toBe("environment-manager clear-previous production '$(id)' --apply")
  })

  it('is in the one line printed after an update, which says that the old value was kept', () => {
    const note = keptPreviousNote('production', 'web-client-secret')
    expect(note).toBe(
      'The old value was kept as previous_client_secret: a provider that checks both columns still accepts it. '
      + 'To clear it: environment-manager clear-previous production web-client-secret --apply',
    )
    expect(note).not.toContain('\n')
  })
})

describe('clearPreviousClientSecret with secretStorage: sha256', () => {
  const digest = (value: string): string => `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`

  function sha256Config(): { config: RotationConfig; secret: IdpClientSecret } {
    const config = makeConfig()
    config.secrets[0].secretStorage = 'sha256'
    return { config, secret: findIdpClientSecret(config, 'production', 'web-client-secret') }
  }

  /** Adapters whose database holds these two columns for the client. */
  function makeStoredAdapters(clientSecret: string | null, previousClientSecret: string | null = digest(OLD)) {
    const adapters = makeAdapters(clientSecret)
    const idpDatabase = {
      ...adapters.idpDatabase,
      readOidcClientSecrets: vi.fn(async () => ({ clientSecret, previousClientSecret })),
      replaceOidcClientSecrets: vi.fn(),
    }
    return { ...adapters, idpDatabase }
  }

  it('accepts a stored digest of the 1Password value: a preview says so and writes nothing', async () => {
    const { config, secret } = sha256Config()
    const adapters = makeStoredAdapters(digest(CURRENT))

    const result = await clearPreviousClientSecret(config, 'production', secret, adapters, reader(CURRENT))

    expect(result).toEqual({ clientId: 'web-app', secretName: 'web-client-secret', status: 'dry-run' })
    expectNoWrite(adapters)
    expect(adapters.idpDatabase.replaceOidcClientSecrets).not.toHaveBeenCalled()
  })

  it('with apply, clears previous_client_secret of that client and writes nothing else', async () => {
    const { config, secret } = sha256Config()
    const adapters = makeStoredAdapters(digest(CURRENT))

    const result = await clearPreviousClientSecret(config, 'production', secret, adapters, reader(CURRENT), { apply: true })

    expect(result).toEqual({ clientId: 'web-app', secretName: 'web-client-secret', status: 'cleared' })
    expect(adapters.idpDatabase.clearPreviousOidcClientSecret).toHaveBeenCalledExactlyOnceWith('postgres://app_user:db-password@host/db', 'web-app')
    expect(adapters.idpDatabase.updateOidcClientSecret).not.toHaveBeenCalled()
    expect(adapters.idpDatabase.replaceOidcClientSecrets).not.toHaveBeenCalled()
  })

  it.each([
    ['the digest of another value', digest(OLD)],
    ['another plaintext', OLD],
    ['the bare digest, without the prefix', digest(CURRENT).slice('sha256:'.length)],
  ])('refuses a real difference, %s: drift, and nothing is cleared', async (_what, stored) => {
    const { config, secret } = sha256Config()
    const adapters = makeStoredAdapters(stored)

    const result = await clearPreviousClientSecret(config, 'production', secret, adapters, reader(CURRENT), { apply: true })

    expect(result.status).toBe('drift')
    expect(result.error).toBe('the client_secret in the database is not the value 1Password holds')
    expectNoWrite(adapters)
  })

  it('accepts a client_secret that is the 1Password value and not hashed yet: the new value is in place', async () => {
    const { config, secret } = sha256Config()
    const adapters = makeStoredAdapters(CURRENT, OLD)

    const result = await clearPreviousClientSecret(config, 'production', secret, adapters, reader(CURRENT), { apply: true })

    expect(result.status).toBe('cleared')
    expect(adapters.idpDatabase.clearPreviousOidcClientSecret).toHaveBeenCalledTimes(1)
    // Hashing what is left is for `sync --apply`: the clear changes one column.
    expect(adapters.idpDatabase.replaceOidcClientSecrets).not.toHaveBeenCalled()
  })

  it('refuses a 1Password value that is itself a digest: an error, and nothing is read or cleared', async () => {
    const { config, secret } = sha256Config()
    const adapters = makeStoredAdapters(digest(CURRENT))

    const result = await clearPreviousClientSecret(config, 'production', secret, adapters, reader(digest(CURRENT)), { apply: true })

    expect(result.status).toBe('error')
    expect(result.error).toContain('the 1Password value begins with "sha256:"')
    expect(result.error).not.toContain(digest(CURRENT))
    expect(adapters.idpDatabase.readOidcClientSecrets).not.toHaveBeenCalled()
    expectNoWrite(adapters)
  })

  it('does not accept a stored digest in plaintext mode', async () => {
    const config = makeConfig()
    const secret = findIdpClientSecret(config, 'production', 'web-client-secret')
    const adapters = makeStoredAdapters(digest(CURRENT))

    const result = await clearPreviousClientSecret(config, 'production', secret, adapters, reader(CURRENT), { apply: true })

    expect(result.status).toBe('drift')
    expectNoWrite(adapters)
  })

  it('never puts a secret value or a digest in its result', async () => {
    const { config, secret } = sha256Config()
    const outcomes = [
      await clearPreviousClientSecret(config, 'production', secret, makeStoredAdapters(digest(CURRENT)), reader(CURRENT), { apply: true }),
      await clearPreviousClientSecret(config, 'production', secret, makeStoredAdapters(digest(OLD)), reader(CURRENT), { apply: true }),
      await clearPreviousClientSecret(config, 'production', secret, makeStoredAdapters(OLD), reader(CURRENT)),
    ]
    const text = JSON.stringify(outcomes)
    for (const value of [CURRENT, OLD, digest(CURRENT), digest(OLD), 'db-password']) expect(text).not.toContain(value)
  })
})
