import { randomBytes } from 'node:crypto'
import { neonBranchId } from './environments.js'
import { serviceAccountExpiry, serviceAccountName } from './new-service-account.js'
import { assertOpArgument, resolveOpField } from './op-field.js'
import type {
  Adapters,
  CreatedServiceAccount,
  DatabaseRotationConfig,
  SecretRotationConfig,
  RotationOutcome,
} from './types.js'

// ---------------------------------------------------------------------------
// rotateDatabase
// ---------------------------------------------------------------------------

export async function rotateDatabase(
  db: DatabaseRotationConfig,
  env: string,
  adapters: Adapters,
  dryRun: boolean,
): Promise<RotationOutcome[]> {
  // Never the production branch for a name that has none: a mistyped or new
  // environment leaves the database alone, in a dry run and in a real one.
  const branchId = neonBranchId(db, env)
  if (!branchId) {
    return [{ name: db.name, env, status: 'skipped', error: `no Neon branch for "${env}"` }]
  }

  if (dryRun) {
    return [{ name: db.name, env, status: 'dry-run', branchId }]
  }

  // 1. Reset role password — returns the authoritative new password
  const newPassword = await adapters.database!.resetRolePassword(db.neon.projectId, branchId, db.neon.roleName)

  // 2. Get connection URI and verify password matches
  let connectionUri = await adapters.database!.getConnectionUri(db.neon.projectId, branchId, db.neon.roleName)
  const parsed = new URL(connectionUri)
  if (parsed.password !== newPassword) {
    console.warn(`[rotate] ${db.name}: getConnectionUri returned a stale password; substituting the reset password`)
    parsed.password = newPassword
    connectionUri = parsed.toString()
  }

  // 3. Write to 1Password — MUST succeed, otherwise 1OP goes stale. The
  //    servers read it from there when their .env is next rendered.
  const opField = resolveOpField(db.onePassword.field, env)
  await adapters.secrets.write(db.onePassword.itemId, opField, connectionUri)

  return [{ name: db.name, env, status: 'ok', branchId }]
}

// ---------------------------------------------------------------------------
// rotateSecret
// ---------------------------------------------------------------------------

/**
 * Whether `rotateSecret` acts on this secret in `env`, where it otherwise
 * leaves it out or reports it as skipped: the secret lists the environment,
 * is not `external` and does not set `skipRotation`. `rotate --due` and the
 * list `rotate --apply` shows before it asks count only these.
 */
export function rotatesSecret(secret: SecretRotationConfig, env: string): boolean {
  return secret.environments.includes(env) && secret.type !== 'external' && !secret.skipRotation
}

/** What `rotateSecret` may be told about an `op-service-account` secret. Other types ignore it. */
export interface RotateSecretOptions {
  /**
   * Names of service accounts that exist already, such as those on record.
   * The account that is created gets a name that is none of them.
   */
  accountNamesInUse?: Iterable<string>
  /** The clock, for the date and time in the account's name and for its `createdAt`. */
  now?: () => Date
}

export async function rotateSecret(
  secret: SecretRotationConfig,
  env: string,
  adapters: Adapters,
  dryRun: boolean,
  options: RotateSecretOptions = {},
): Promise<RotationOutcome[]> {
  // Skip if env not in secret.environments
  if (!secret.environments.includes(env)) {
    return []
  }

  if (secret.type === 'external') {
    return [{ name: secret.name, env, status: 'skipped', error: 'external secrets are not rotated' }]
  }

  if (secret.skipRotation) {
    return [{ name: secret.name, env, status: 'skipped', error: 'skipRotation is set' }]
  }

  if (dryRun) {
    return [{ name: secret.name, env, status: 'dry-run' }]
  }

  // Generate or read value based on type
  let value: string

  switch (secret.type) {
    case 'random': {
      if (secret.format === 'alphanumeric') {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
        const len = secret.byteLength ?? 32
        const bytes = randomBytes(len * 2)
        let result = ''
        for (let i = 0; i < bytes.length && result.length < len; i++) {
          if (bytes[i] < 248) {
            result += chars[bytes[i] % 62]
          }
        }
        value = result
      } else {
        value = randomBytes(secret.byteLength ?? 32).toString('hex')
      }
      break
    }
    case 'idp-client': {
      // Generate new secret value — DB update is handled by sync --apply via reconcileOidcClients
      value = randomBytes(secret.byteLength ?? 32).toString('hex')
      break
    }
    case 'op-service-account': {
      const cfg = secret.opServiceAccount
      if (!cfg) {
        return [{ name: secret.name, env, status: 'error', error: 'op-service-account requires opServiceAccount config' }]
      }

      // `op` shows the token once, when the account is created. Every
      // destination but the settings file is filled from 1Password, so an
      // entry with neither would create an account and keep its token nowhere.
      if (!secret.onePassword && !cfg.settingsLocalPath) {
        return [{
          name: secret.name,
          env,
          status: 'error',
          error: 'op-service-account has nowhere to keep the new token: give the entry `onePassword`, or `opServiceAccount.settingsLocalPath`',
        }]
      }

      // With a settings file and no `onePassword`, that file is the token's
      // only copy. A scheduled run does not write it, and a file that cannot
      // be read as JSON cannot be written either: create no account then.
      if (!secret.onePassword && cfg.settingsLocalPath) {
        // biome-ignore lint/nursery/noProcessEnv: the scheduled job sets it
        if (process.env.EM_SCHEDULED) {
          return [{
            name: secret.name,
            env,
            status: 'error',
            error: `op-service-account has nowhere to keep the new token in a scheduled run, which does not write ${cfg.settingsLocalPath}: `
              + `give the entry \`onePassword\`, or rotate it in the repository with \`environment-manager rotate ${env} --apply --secret ${secret.name}\``,
          }]
        }
        try {
          const { readSettings } = await import('./settings-local.js')
          readSettings(cfg.settingsLocalPath)
        } catch (err) {
          // What a JSON parser says quotes the file, and the file may hold the token in use.
          const reason = (err as Error).name === 'SyntaxError' ? 'it is not valid JSON' : (err as Error).message
          return [{
            name: secret.name,
            env,
            status: 'error',
            error: `${cfg.settingsLocalPath} cannot be read (${reason}), and it is the only place this entry keeps the new token: `
              + 'fix the file, or give the entry `onePassword`',
          }]
        }
      }

      // This type requires full user auth — fail if running as service account
      // biome-ignore lint/nursery/noProcessEnv: must check env directly
      if (process.env.OP_SERVICE_ACCOUNT_TOKEN) {
        return [{
          name: secret.name,
          env,
          status: 'error',
          error: 'op-service-account rotation requires full user auth. Unset OP_SERVICE_ACCOUNT_TOKEN and sign in as a user.',
        }]
      }

      // The account name is a positional argument of `op service-account create`.
      try {
        assertOpArgument(cfg.accountName, 'opServiceAccount.accountName')
      } catch (err) {
        return [{ name: secret.name, env, status: 'error', error: (err as Error).message }]
      }

      const { execFile } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execFileAsync = promisify(execFile)

      // Every rotation creates an account, and the one it replaces stays. The
      // date and time in the name tell the two apart on 1Password.com, where
      // the old one has to be revoked.
      const now = options.now ?? (() => new Date())
      const accountName = serviceAccountName(cfg.accountName, now(), options.accountNamesInUse)

      console.log(`[rotate] Creating new 1Password service account "${accountName}"...`)
      const { stdout: token } = await execFileAsync('op', [
        'service-account', 'create', accountName,
        `--expires-in=${cfg.expiresIn}`,
        `--vault=${cfg.vault}:${cfg.permissions}`,
        '--raw',
      ])
      value = token.trim()
      console.log(`[rotate] Service account created (token length: ${value.length})`)

      // What the caller records and prints about the account: its name and
      // times, never the token. The time is read after `op` returns, so the
      // expiry worked out from it is not before the one 1Password keeps.
      const createdAt = now()
      const serviceAccount: CreatedServiceAccount = {
        accountName,
        createdAt: createdAt.toISOString(),
        expiresIn: String(cfg.expiresIn),
        expiresAt: serviceAccountExpiry(createdAt, cfg.expiresIn),
      }

      // The account exists now: store its token before anything else can fail.
      if (secret.onePassword) {
        await adapters.secrets.write(secret.onePassword.itemId, resolveOpField(secret.onePassword.field, env), value)
      }

      // The settings file is optional: an entry without one keeps its token
      // in 1Password, and in GitHub when it has a target there.
      const settingsPath = cfg.settingsLocalPath
      if (!settingsPath) {
        return [{ name: secret.name, env, status: 'ok', serviceAccount }]
      }

      // biome-ignore lint/nursery/noProcessEnv: the scheduled job sets it
      if (process.env.EM_SCHEDULED) {
        console.log(`[rotate] Scheduled run: left ${settingsPath} alone; run \`environment-manager sync ${env} --apply\` in the repository to update it`)
      } else {
        try {
          const { writeSettingsToken } = await import('./settings-local.js')
          writeSettingsToken(settingsPath, value)
          console.log(`[rotate] Updated ${settingsPath}`)
        } catch (err) {
          // Without `onePassword` the file was the token's only copy. No
          // `serviceAccount`: the caller records one, and says to revoke the
          // account it replaced, only when the new token was kept.
          if (!secret.onePassword) {
            return [{
              name: secret.name,
              env,
              status: 'error',
              error: `could not write the new token to ${settingsPath} (${(err as Error).message}), the only place this entry keeps it: `
                + `the token of the new service account "${accountName}" is lost. `
                + 'Delete that account on 1Password.com, and keep the one it was to replace. '
                + 'Then make the file writable, or give the entry `onePassword`, and rotate again',
            }]
          }
          console.warn(`[rotate] Could not update ${settingsPath} (${(err as Error).message}); the token is in 1Password, run \`environment-manager sync ${env} --apply\` to retry`)
        }
      }
      return [{ name: secret.name, env, status: 'ok', serviceAccount }]
    }
    case 'github-pat': {
      return [{
        name: secret.name,
        env,
        status: 'error',
        error: 'GitHub has no API to create fine-grained PATs: create one by hand, write it to 1Password, run `environment-manager sync`, then `environment-manager record ' + secret.name + '`',
      }]
    }
  }

  // Write to 1Password if configured — MUST succeed, or 1Password (which the
  // rendered .env files and GitHub secrets are built from) goes stale.
  // Convention: production uses the base field, preview appends _preview
  // (same convention as rotateDatabase).
  if (secret.onePassword) {
    const opField = resolveOpField(secret.onePassword.field, env)
    await adapters.secrets.write(secret.onePassword.itemId, opField, value)
  }

  // GitHub push is handled by sync --apply via reconcileGitHubSecrets

  return [{ name: secret.name, env, status: 'ok' }]
}
