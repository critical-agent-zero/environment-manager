import { lookUpOidcClient, type IdpClientSecret, type SecretReader } from './reconcile-oidc.js'
import type { Adapters, RotationConfig } from './types.js'

/**
 * What became of one client's previous secret.
 *
 * - `cleared`: `previous_client_secret` is now NULL.
 * - `dry-run`: nothing was written; with `apply` it would have been cleared.
 * - `drift`: the database does not hold the value 1Password has, so the new
 *   value is not in place yet. Nothing was cleared.
 * - `not-found`: the database has no such client.
 * - `error`: the row could not be found, read or written.
 */
export interface ClearPreviousResult {
  clientId: string
  secretName: string
  status: 'cleared' | 'dry-run' | 'drift' | 'not-found' | 'error'
  error?: string
}

/** One word of a command line, quoted when a shell would split or expand it. */
export function shellWord(word: string): string {
  return /^[A-Za-z0-9_.@%+=:,/-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`
}

/** The command that clears the previous client secret of one secret. */
export function clearPreviousCommand(env: string, secretName: string): string {
  return `environment-manager clear-previous ${shellWord(env)} ${shellWord(secretName)} --apply`
}

/**
 * The line `sync --apply` and `rotate --apply` print under a client they
 * updated: an update keeps the old value, and this is how it is dropped.
 */
export function keptPreviousNote(env: string, secretName: string): string {
  return 'The old value was kept as previous_client_secret: a provider that checks both columns still accepts it. '
    + `To clear it: ${clearPreviousCommand(env, secretName)}`
}

/**
 * The `idp-client` secret `name` of rotation.yaml, in `env`.
 *
 * Throws for a name rotation.yaml does not define, for a secret of another
 * type, for one that names no client or no database, and for one that does
 * not list the environment. It reads only the config, so a command can refuse
 * a name before it loads any credential.
 */
export function findIdpClientSecret(rotationConfig: RotationConfig, env: string, name: string): IdpClientSecret {
  const secret = rotationConfig.secrets.find((s) => s.name === name)
  if (!secret) {
    if (rotationConfig.databases.some((d) => d.name === name)) {
      throw new Error(`"${name}" is a database, not a secret: name an idp-client secret of rotation.yaml`)
    }
    const known = rotationConfig.secrets.filter((s) => s.type === 'idp-client').map((s) => s.name)
    const list = known.length ? `idp-client secrets: ${known.join(', ')}` : 'it defines no idp-client secret'
    throw new Error(`"${name}" is not a secret in rotation.yaml (${list})`)
  }
  if (secret.type !== 'idp-client') {
    throw new Error(`"${name}" is a ${secret.type} secret: only an idp-client secret has a previous client secret`)
  }
  for (const key of ['oidcClientId', 'idpDatabase'] as const) {
    if (!secret[key]) {
      throw new Error(`"${name}" has no ${key}, so no database holds a client secret for it`)
    }
  }
  if (!secret.environments.includes(env)) {
    const listed = secret.environments.length ? `its environments: ${secret.environments.join(', ')}` : 'it lists none'
    throw new Error(`"${name}" is not in the environment "${env}" (${listed})`)
  }
  return secret as IdpClientSecret
}

/**
 * The secret whose previous client secret `rotate <env> --clear-previous`
 * clears once it has rotated it: the one `--secret` names.
 *
 * Throws when the flag cannot do what it says: with `--skip-sync`, which
 * leaves out the write to the database that the clear waits for; without
 * `--secret`; for a secret `findIdpClientSecret` refuses; and for one that
 * `rotate` does not rotate. It reads only the config.
 */
export function clearPreviousTarget(
  rotationConfig: RotationConfig,
  env: string,
  opts: { secret?: string; skipSync?: boolean },
): IdpClientSecret {
  if (opts.skipSync) {
    throw new Error(
      '--clear-previous cannot be combined with --skip-sync: the previous client secret is cleared only after the new one '
      + 'is in the database, and --skip-sync leaves that write out; drop one of the two',
    )
  }
  if (opts.secret === undefined) {
    throw new Error(
      '--clear-previous needs --secret <name>, naming one idp-client secret: it clears the previous client secret of '
      + 'the secret this run rotates, and of no other',
    )
  }
  const secret = findIdpClientSecret(rotationConfig, env, opts.secret)
  if (secret.skipRotation) {
    throw new Error(
      `"${secret.name}" has skipRotation set, so \`rotate\` does not rotate it and --clear-previous has nothing to follow. `
      + `To clear its previous client secret, run \`${clearPreviousCommand(env, secret.name)}\``,
    )
  }
  return secret
}

/**
 * Clears `previous_client_secret` of one client, so that the value an earlier
 * rotation replaced stops working with a provider that checks both columns.
 * `client_secret` is not touched.
 *
 * It finds the row and the 1Password value as `reconcileOidcClients` does,
 * and clears only when the database already holds the value 1Password has:
 * on drift the new value is not in place, and clearing would leave the
 * client with a secret nobody was given. For a secret with `secretStorage:
 * sha256` the database holds a digest, and it is the digest of that value
 * which must be there: `storedSecretMatches` decides in both modes. Without
 * `apply` it writes nothing and reports `dry-run` where it would have cleared.
 *
 * `secret` comes from `findIdpClientSecret`. No result carries a secret
 * value or the connection string.
 */
export async function clearPreviousClientSecret(
  rotationConfig: RotationConfig,
  env: string,
  secret: IdpClientSecret,
  adapters: Adapters,
  readSecret?: SecretReader,
  options: { apply?: boolean } = {},
): Promise<ClearPreviousResult> {
  const client = { clientId: secret.oidcClientId, secretName: secret.name }
  const { database, idpDatabase } = adapters
  if (!database || !idpDatabase) {
    return { ...client, status: 'error', error: 'database adapters not available' }
  }

  const lookup = await lookUpOidcClient(rotationConfig, secret, env, { database, idpDatabase }, readSecret)
  if (!lookup.found) {
    return { ...client, status: lookup.status, error: lookup.error }
  }
  if (!lookup.inSync) {
    return { ...client, status: 'drift', error: 'the client_secret in the database is not the value 1Password holds' }
  }
  if (!options.apply) {
    return { ...client, status: 'dry-run' }
  }

  try {
    await idpDatabase.clearPreviousOidcClientSecret(lookup.connectionUri, secret.oidcClientId)
  } catch (err) {
    return { ...client, status: 'error', error: `database operation failed: ${err}` }
  }
  return { ...client, status: 'cleared' }
}
