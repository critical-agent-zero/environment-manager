import { createHash } from 'node:crypto'
import { neonBranchId } from './environments.js'
import { resolveOpField, readOpItemField } from './op-field.js'
import type {
  Adapters,
  DatabaseProvider,
  IdpDatabaseWriter,
  OidcClientSecrets,
  RotationConfig,
  SecretRotationConfig,
  SecretStorage,
} from './types.js'

export type { SecretStorage } from './types.js'

/** The two columns of `oidc_clients` that hold a client secret. */
export type OidcSecretColumn = 'client_secret' | 'previous_client_secret'

/**
 * What became of one client.
 *
 * - `ok`: the database holds the value 1Password has, in the form its
 *   `secretStorage` asks for.
 * - `updated`: it did not, and now does. The value it held before is in
 *   `previous_client_secret`.
 * - `drift`: a preview; with `--apply` it would have been updated.
 * - `hashed`, with `secretStorage: sha256` only: the client secret was the
 *   value 1Password has, and `unhashedColumns` held plaintext. Each was
 *   replaced by its digest, in place. The secret itself did not change.
 * - `unhashed`: a preview of `hashed`; nothing was written.
 * - `digest-kept`, after a rotation only (`rotated` in the options): the row
 *   holds a digest, this rotation.yaml has no `secretStorage` for the secret,
 *   and the run did not rotate it. Nothing was written, in a preview or not.
 * - `not-found`: the database has no such client.
 * - `error`: the row could not be found, read or written.
 */
export interface OidcReconcileResult {
  clientId: string
  secretName: string
  status: 'ok' | 'updated' | 'drift' | 'hashed' | 'unhashed' | 'digest-kept' | 'not-found' | 'error'
  /** With `hashed` and `unhashed`: the columns that held a value without the `sha256:` prefix. */
  unhashedColumns?: OidcSecretColumn[]
  error?: string
}

export type SecretReader = (itemId: string, field: string) => Promise<string>

const defaultReadOpField = readOpItemField

/** An `idp-client` secret that names its client and the database that holds it. */
export type IdpClientSecret = SecretRotationConfig & { oidcClientId: string; idpDatabase: string }

const SECRET_STORAGES: readonly SecretStorage[] = ['plaintext', 'sha256']

/**
 * What marks a stored value as a digest. A generated secret is 64 hex
 * characters by default, like a SHA-256 digest, so the digest alone could not
 * be told from a secret that is not hashed yet.
 */
const SHA256_PREFIX = 'sha256:'

/**
 * A client secret as `secretStorage: sha256` keeps it: `sha256:` and the
 * lowercase hex SHA-256 of the value's UTF-8 bytes. There is no salt: the
 * same value always gives the same text, which is what lets a stored value be
 * compared with the one 1Password has.
 */
export function hashClientSecret(value: string): string {
  return SHA256_PREFIX + createHash('sha256').update(value, 'utf8').digest('hex')
}

/** A value of either column as sha256 storage keeps it: hashed, unless it has the prefix already. NULL stays NULL. */
function hashedOnce(stored: string | null): string | null {
  return stored === null || stored.startsWith(SHA256_PREFIX) ? stored : hashClientSecret(stored)
}

/**
 * Whether `stored`, the `client_secret` the database holds for a client, is
 * `expected`, the value 1Password has.
 *
 * This is the one comparison behind `sync`, `rotate` and `clear-previous`:
 * each of them finds a client through `lookUpOidcClient`, which calls it.
 * `secretStorage` says how the database keeps the value:
 *
 * - `plaintext`: as it is, so the two must be the same text.
 * - `sha256`: as `hashClientSecret` gives it, so `stored` is compared with
 *   the digest of `expected`. A `stored` without the `sha256:` prefix is a
 *   value that is not hashed yet, and is compared as plaintext. An
 *   `expected` with the prefix therefore never matches what is stored for
 *   it; `lookUpOidcClient` refuses such a value before it gets here.
 *
 * A mode this function does not know is refused: it never calls two values
 * equal that it cannot compare.
 */
export function storedSecretMatches(
  stored: string,
  expected: string,
  secretStorage: SecretStorage = 'plaintext',
): boolean {
  if (secretStorage === 'plaintext') return stored === expected
  if (secretStorage === 'sha256') {
    return stored.startsWith(SHA256_PREFIX) ? stored === hashClientSecret(expected) : stored === expected
  }
  throw new Error(`unknown secret storage ${JSON.stringify(secretStorage)}`)
}

/**
 * What `lookUpOidcClient` found: how to reach the client's row and whether
 * the row holds the value 1Password has, or why the row could not be read.
 * `not-found` is a database that has no such client. With `secretStorage:
 * sha256`, `stored` is what the two columns hold; a caller must not print it.
 * `digestAsPlaintext` is there when the secret is compared as plaintext and
 * `client_secret` is a digest all the same: a row that sha256 storage wrote.
 */
export type OidcClientLookup =
  | { found: true; connectionUri: string; expectedValue: string; inSync: boolean; stored?: OidcClientSecrets; digestAsPlaintext?: true }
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
  const notFound: OidcClientLookup = { found: false, status: 'not-found', error: `oidc client "${secret.oidcClientId}" not found in database` }

  // Validation refuses any other value; this covers a caller that skipped it.
  const secretStorage = secret.secretStorage ?? 'plaintext'
  if (!SECRET_STORAGES.includes(secretStorage)) {
    return failed(`unknown secretStorage ${JSON.stringify(secretStorage)}`)
  }
  // Hashed storage reads both columns, to find a value that is not hashed
  // yet, and replaces such a value in place. Refused before anything is read.
  const { idpDatabase } = adapters
  if (secretStorage === 'sha256' && !(idpDatabase.readOidcClientSecrets && idpDatabase.replaceOidcClientSecrets)) {
    return failed('secretStorage sha256 needs a database adapter with readOidcClientSecrets and replaceOidcClientSecrets')
  }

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

  // The prefix is all that tells a digest from a secret. A secret that has it
  // would be stored unhashed and taken for a digest from then on, and the
  // digest of a secret, put in 1Password by mistake, would be hashed again.
  // Refused before the database is reached; the value is not in the message.
  if (secretStorage === 'sha256' && expectedValue.startsWith(SHA256_PREFIX)) {
    return failed(
      `the 1Password value begins with "${SHA256_PREFIX}", which secretStorage sha256 takes for a digest: `
      + '1Password must hold the secret itself, and a secret cannot begin that way',
    )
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
  let stored: OidcClientSecrets | undefined
  try {
    if (secretStorage === 'sha256') {
      stored = await idpDatabase.readOidcClientSecrets!(connectionUri, secret.oidcClientId) ?? undefined
      if (!stored) return notFound
      currentSecret = stored.clientSecret
    } else {
      currentSecret = await idpDatabase.readOidcClientSecret(connectionUri, secret.oidcClientId)
    }
  } catch (err) {
    return failed(`database operation failed: ${err}`)
  }
  if (currentSecret === null) return notFound

  const inSync = storedSecretMatches(currentSecret, expectedValue, secretStorage)
  if (stored) return { found: true, connectionUri, expectedValue, inSync, stored }
  // Compared as plaintext. A value that hashed storage would leave as it is has the prefix of a digest.
  return hashedOnce(currentSecret) === currentSecret
    ? { found: true, connectionUri, expectedValue, inSync, digestAsPlaintext: true }
    : { found: true, connectionUri, expectedValue, inSync }
}

/**
 * Reconciles every `idp-client` secret of `env` with the value 1Password has.
 *
 * `rotated` is given by `rotate`, for the reconcile that follows a rotation:
 * the names of what that run rotated. A client is then left as it is, with
 * status `digest-kept`, when all of this holds:
 *
 * - the run did not rotate its secret,
 * - its entry has no `secretStorage` key at all, and
 * - its `client_secret` is a digest, which differs from the 1Password value.
 *
 * That is a row `secretStorage: sha256` wrote, met by a rotation.yaml from
 * before the key, such as the copy of a schedule that was not installed
 * again. Writing the secret itself over it would put the plaintext back and
 * push the digest of the previous secret out of `previous_client_secret`, for
 * a secret nobody asked to change. Without `rotated`, as in `sync`, with an
 * explicit `secretStorage: plaintext`, and for a secret the run did rotate,
 * the secret itself is written over the digest as before.
 */

export async function reconcileOidcClients(
  rotationConfig: RotationConfig,
  env: string,
  adapters: Adapters,
  readSecret: SecretReader = defaultReadOpField,
  options: { dryRun?: boolean; rotated?: ReadonlySet<string> } = {},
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

    // With sha256 storage: the columns that hold a value without the prefix.
    const stored = lookup.stored
    const unhashedColumns: OidcSecretColumn[] = stored
      ? ([['client_secret', stored.clientSecret], ['previous_client_secret', stored.previousClientSecret]] as const)
          .filter(([, value]) => value !== hashedOnce(value))
          .map(([column]) => column)
      : []

    const keepDigest = lookup.digestAsPlaintext && !lookup.inSync
      && secret.secretStorage === undefined
      && options.rotated !== undefined && !options.rotated.has(secret.name)

    if (lookup.inSync && unhashedColumns.length === 0) {
      results.push({ ...client, status: 'ok' })
    } else if (keepDigest) {
      results.push({ ...client, status: 'digest-kept' })
    } else if (options.dryRun) {
      results.push(lookup.inSync ? { ...client, status: 'unhashed', unhashedColumns } : { ...client, status: 'drift' })
    } else {
      try {
        if (stored && lookup.inSync) {
          // The secret is the one 1Password has, and is not hashed in every
          // column yet. Each value is hashed where it is: an update would
          // move the plaintext of client_secret to previous_client_secret.
          await idpDatabase.replaceOidcClientSecrets!(lookup.connectionUri, secret.oidcClientId, stored, {
            clientSecret: hashedOnce(stored.clientSecret),
            previousClientSecret: hashedOnce(stored.previousClientSecret),
          })
          results.push({ ...client, status: 'hashed', unhashedColumns })
        } else if (stored && unhashedColumns.includes('client_secret')) {
          // A new value over a plaintext one. The old value is kept as its
          // digest, in the same statement as the new digest is written.
          await idpDatabase.replaceOidcClientSecrets!(lookup.connectionUri, secret.oidcClientId, stored, {
            clientSecret: hashClientSecret(lookup.expectedValue),
            previousClientSecret: hashedOnce(stored.clientSecret),
          })
          results.push({ ...client, status: 'updated' })
        } else {
          // The old value moves to previous_client_secret as the database
          // holds it: with sha256 storage, its digest. Nothing here clears
          // it: that is `clearPreviousClientSecret`, and only when it is asked for.
          const value = stored ? hashClientSecret(lookup.expectedValue) : lookup.expectedValue
          await idpDatabase.updateOidcClientSecret(lookup.connectionUri, secret.oidcClientId, value)
          results.push({ ...client, status: 'updated' })
        }
      } catch (err) {
        results.push({ ...client, status: 'error', error: `database operation failed: ${err}` })
      }
    }
  }

  return results
}
