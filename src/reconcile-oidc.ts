import { neonBranchId } from './environments.js'
import { resolveOpField, readOpItemField } from './op-field.js'
import type {
  Adapters,
  DatabaseProvider,
  IdpDatabaseWriter,
  RotationConfig,
  SecretRotationConfig,
} from './types.js'

export interface OidcReconcileResult {
  clientId: string
  secretName: string
  status: 'ok' | 'updated' | 'drift' | 'not-found' | 'error'
  error?: string
}

export type SecretReader = (itemId: string, field: string) => Promise<string>

const defaultReadOpField = readOpItemField

/** An `idp-client` secret that names its client and the database that holds it. */
export type IdpClientSecret = SecretRotationConfig & { oidcClientId: string; idpDatabase: string }

/**
 * How the provider's database keeps a client secret: as the value itself.
 * A storage mode that is added later is added here.
 */
export type SecretStorage = 'plaintext'

/**
 * Whether `stored`, the `client_secret` the database holds for a client, is
 * `expected`, the value 1Password has.
 *
 * This is the one comparison behind `sync`, `rotate` and `clear-previous`:
 * each of them finds a client through `lookUpOidcClient`, which calls it.
 * `secretStorage` says how the database keeps the value, so that a mode which
 * does not keep the value itself can be compared here without a change to
 * those commands. A mode this function does not know is refused: it never
 * calls two values equal that it cannot compare.
 */
export function storedSecretMatches(
  stored: string,
  expected: string,
  secretStorage: SecretStorage = 'plaintext',
): boolean {
  if (secretStorage === 'plaintext') return stored === expected
  throw new Error(`unknown secret storage ${JSON.stringify(secretStorage)}`)
}

/**
 * What `lookUpOidcClient` found: how to reach the client's row and whether
 * the row holds the value 1Password has, or why the row could not be read.
 * `not-found` is a database that has no such client.
 */
export type OidcClientLookup =
  | { found: true; connectionUri: string; expectedValue: string; inSync: boolean }
  | { found: false; status: 'not-found' | 'error'; error: string }

/**
 * Finds one client: the database and branch of the secret's `idpDatabase` in
 * `env`, the 1Password field that holds the expected value, and the row of
 * `oidc_clients`. It compares the two with `storedSecretMatches` and writes
 * nothing. `reconcileOidcClients` and `clearPreviousClientSecret` both start
 * here, so they agree on which row a secret means and on what "in sync" is.
 */
export async function lookUpOidcClient(
  rotationConfig: RotationConfig,
  secret: IdpClientSecret,
  env: string,
  adapters: { database: DatabaseProvider; idpDatabase: IdpDatabaseWriter },
  readSecret: SecretReader = defaultReadOpField,
): Promise<OidcClientLookup> {
  const failed = (error: string): OidcClientLookup => ({ found: false, status: 'error', error })

  const dbConfig = rotationConfig.databases.find(d => d.name === secret.idpDatabase)
  if (!dbConfig) {
    return failed(`database config "${secret.idpDatabase}" not found in rotation.yaml`)
  }

  // Never the production branch for a name that has none. Validation
  // refuses such a config; this covers a caller that skipped it.
  const branchId = neonBranchId(dbConfig, env)
  if (!branchId) {
    return failed(`database "${dbConfig.name}" has no Neon branch for "${env}"`)
  }

  if (!secret.onePassword) {
    return failed('no onePassword config for this secret')
  }

  // Resolve expected value from 1Password (same convention as rotate: preview appends _preview)
  let expectedValue: string
  try {
    const opField = resolveOpField(secret.onePassword.field, env)
    expectedValue = await readSecret(secret.onePassword.itemId, opField)
  } catch (err) {
    return failed(`failed to resolve 1Password value: ${err}`)
  }

  // Get IDP database connection URI
  let connectionUri: string
  try {
    connectionUri = await adapters.database.getConnectionUri(
      dbConfig.neon.projectId, branchId, dbConfig.neon.roleName,
    )
  } catch (err) {
    return failed(`failed to get DB connection URI: ${err}`)
  }

  // Read current DB value and compare
  let currentSecret: string | null
  try {
    currentSecret = await adapters.idpDatabase.readOidcClientSecret(connectionUri, secret.oidcClientId)
  } catch (err) {
    return failed(`database operation failed: ${err}`)
  }
  if (currentSecret === null) {
    return { found: false, status: 'not-found', error: `oidc client "${secret.oidcClientId}" not found in database` }
  }

  return { found: true, connectionUri, expectedValue, inSync: storedSecretMatches(currentSecret, expectedValue) }
}

export async function reconcileOidcClients(
  rotationConfig: RotationConfig,
  env: string,
  adapters: Adapters,
  readSecret: SecretReader = defaultReadOpField,
  options: { dryRun?: boolean } = {},
): Promise<OidcReconcileResult[]> {
  const results: OidcReconcileResult[] = []

  const idpClientSecrets = rotationConfig.secrets.filter(
    (s): s is IdpClientSecret =>
      s.type === 'idp-client'
      && s.environments.includes(env)
      && !!s.oidcClientId
      && !!s.idpDatabase,
  )

  if (idpClientSecrets.length === 0) return results
  const { database, idpDatabase } = adapters
  if (!database || !idpDatabase) {
    console.warn('[reconcile-oidc] Skipping: database adapters not available')
    return results
  }

  for (const secret of idpClientSecrets) {
    const client = { clientId: secret.oidcClientId, secretName: secret.name }

    const lookup = await lookUpOidcClient(rotationConfig, secret, env, { database, idpDatabase }, readSecret)
    if (!lookup.found) {
      results.push({ ...client, status: lookup.status, error: lookup.error })
      continue
    }

    if (lookup.inSync) {
      results.push({ ...client, status: 'ok' })
    } else if (options.dryRun) {
      results.push({ ...client, status: 'drift' })
    } else {
      // The old value moves to previous_client_secret. Nothing here clears
      // it: that is `clearPreviousClientSecret`, and only when it is asked for.
      try {
        await idpDatabase.updateOidcClientSecret(lookup.connectionUri, secret.oidcClientId, lookup.expectedValue)
        results.push({ ...client, status: 'updated' })
      } catch (err) {
        results.push({ ...client, status: 'error', error: `database operation failed: ${err}` })
      }
    }
  }

  return results
}
