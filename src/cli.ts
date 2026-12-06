#!/usr/bin/env node

import { resolve } from 'node:path'
import { LegacyCommand } from './commander-compat.js'
import { loadManifest, parseRotationConfig, readRotationConfig } from './manifest.js'
import { reconcileOidcClients, type OidcReconcileResult } from './reconcile-oidc.js'
import { reconcileGitHubSecrets, defaultReadOpField as readOpField, type GitHubReconcileResult } from './reconcile-github.js'
import { computeRender, writeEnvFile, type RenderResult } from './render.js'
import { rotateDatabase, rotateSecret, rotatesSecret } from './rotate.js'
import { confirmRotation, confirmationRefusal, formatRotationPlan, planRotation } from './confirm-rotation.js'
import {
  clearPreviousClientSecret, clearPreviousCommand, clearPreviousTarget, findIdpClientSecret, keptPreviousNote,
} from './clear-previous.js'
import { validateRotationConfig } from './config-validation.js'
import { resolveToolEnv, type ToolCredentials } from './resolve-tool-env.js'
import { OnePasswordSecretStore } from './adapters/onepassword.js'
import { NeonDatabaseProvider } from './adapters/neon.js'
import { PostgresIdpDatabaseWriter } from './adapters/idp-postgres.js'
import { GitHubCISecretStore } from './adapters/github.js'
import { verifyGitHubSecrets } from './verify-github.js'
import { formatGitHubReconcile, formatGitHubVerification } from './print-github.js'
import { fingerprintKeyReader, type FingerprintKeyReader } from './fingerprint-key.js'
import { checksGitHubTargets } from './github-targets.js'
import { syncGitHub } from './sync-github.js'
import { checkStaleness, loadRotationState, recordRotation, rotationKey } from './rotation-state.js'
import {
  loadServiceAccounts, markServiceAccountRevoked, recordServiceAccount, serviceAccountsFile,
  supersededAccountLines, supersededReminder, supersededServiceAccounts, type ServiceAccountRecord, type SupersededReminder,
} from './service-accounts.js'
import { reconcileClaudeCode, type ClaudeCodeReconcileResult } from './reconcile-claude-code.js'
import { selectDue } from './due.js'
import { selectRotationTargets } from './rotation-selection.js'
import { assertKnownEnvironment, inEnvironment, neonBranchId } from './environments.js'
import { resolveGitHubToken } from './github-token.js'
import { notify } from './notify.js'
import { writeSettingsToken } from './settings-local.js'
import { resolveOpField } from './op-field.js'
import {
  driftLines, installSchedule, packageVersion, readApprovedSnapshot, scheduleStatus, SnapshotNotApprovedError, uninstallSchedule,
} from './schedule.js'
import type {
  Adapters, RotationConfig, RotationOutcome, RotationStalenessWarning, GitHubSecretVerification, SecretRotationConfig,
} from './types.js'

/** One line for the user; EM_DEBUG=1 adds the stack. */
function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  if (/spawn op ENOENT/.test(message)) {
    return 'The 1Password CLI (op) was not found. Install it and turn on its desktop app integration: https://developer.1password.com/docs/cli/get-started/'
  }
  return message
}

function getRepoRoot(): string {
  return resolve(process.cwd())
}

/**
 * Loads rotation.yaml and throws, listing every problem, unless it is valid.
 * This is the only place a command reads the file: none acts on a config that
 * validation refuses, and what a command acts on is what was checked, not a
 * second read of a file that may have changed since.
 *
 * With `approvedOnly`, for the scheduled job, `root` is the snapshot
 * `schedule install` took. The file is still read once, and is parsed only if
 * its bytes are the ones approved.json records; SnapshotNotApprovedError
 * otherwise.
 */
function loadValidRotationConfig(root: string, opts: { approvedOnly?: boolean } = {}): RotationConfig {
  return readValidRotationConfig(root, opts).config
}

/**
 * What `loadValidRotationConfig` does, with the bytes that were read and
 * checked. `schedule install` copies and approves those bytes: it installs a
 * release in between, and the file may have changed by the time that is done.
 */
function readValidRotationConfig(root: string, opts: { approvedOnly?: boolean } = {}): { config: RotationConfig; bytes: Buffer } {
  const bytes = opts.approvedOnly ? readApprovedSnapshot(root) : readRotationConfig(root)
  const config = parseRotationConfig(bytes.toString('utf-8'))
  const errors = validateRotationConfig(config)
  if (errors.length) {
    throw new Error(`config validation failed:\n${errors.map((e) => `  x ${e}`).join('\n')}`)
  }
  return { config, bytes }
}

/**
 * Checks the environment name, then loads the tool's own credentials:
 * NEON_API_KEY and GITHUB_TOKEN, from the environment or else from `toolEnv`.
 * `config` comes from `loadValidRotationConfig`, so a config or a name that
 * is refused costs no 1Password call. The credentials are returned for
 * `buildAdapters` and are not put in `process.env`, so no program a command
 * starts inherits them.
 */
async function bootstrapEnv(config: RotationConfig, env: string): Promise<ToolCredentials> {
  assertKnownEnvironment(config, env)
  return resolveToolEnv(config.toolEnv, new OnePasswordSecretStore())
}

/** Neon is only needed for database rotation and OIDC client reconciliation. */
function usesNeon(config: RotationConfig): boolean {
  return config.databases.length > 0 || config.secrets.some((s) => s.type === 'idp-client')
}

/** `credentials` come from `bootstrapEnv`: this reads neither credential from the environment itself. */
function buildAdapters(credentials: ToolCredentials, opts: { needsDb?: boolean; needsGithub?: boolean } = {}): Adapters {
  const adapters: Adapters = {
    secrets: new OnePasswordSecretStore(),
  }
  if (opts.needsDb) {
    if (!credentials.NEON_API_KEY) {
      console.error('Error: NEON_API_KEY is required: set it in the environment, or give it an op:// reference under `toolEnv` in rotation.yaml')
      process.exit(1)
    }
    adapters.database = new NeonDatabaseProvider(credentials.NEON_API_KEY)
    adapters.idpDatabase = new PostgresIdpDatabaseWriter()
  }
  // With no GITHUB_TOKEN from the environment or `toolEnv`, the `gh` login is used.
  const githubToken = opts.needsGithub ? resolveGitHubToken(credentials) : undefined
  if (githubToken) {
    adapters.ciSecrets = new GitHubCISecretStore(githubToken)
  }
  return adapters
}

/**
 * The reader of this run's `fingerprintKey`, for the functions that compare
 * and write fingerprints, or undefined when rotation.yaml has no key.
 *
 * `secrets` are those whose GitHub targets the command goes on to check. With
 * such a target, and a token to reach it with, the key is read here, so that
 * a key that cannot be read stops the command before it has written
 * anything. Otherwise nothing is read: a command that checks no GitHub target
 * never asks 1Password for the key.
 */
async function loadFingerprintKey(
  config: RotationConfig,
  secrets: SecretRotationConfig[],
  env: string,
  adapters: Adapters,
): Promise<FingerprintKeyReader | undefined> {
  const fingerprintKey = fingerprintKeyReader(config, adapters.secrets)
  if (fingerprintKey && adapters.ciSecrets && checksGitHubTargets(secrets, env)) await fingerprintKey()
  return fingerprintKey
}

function printGitHubVerification(results: GitHubSecretVerification[]): void {
  for (const line of formatGitHubVerification(results)) console.log(line)
}

function printGitHubReconcile(results: GitHubReconcileResult[]): void {
  for (const line of formatGitHubReconcile(results)) console.log(line)
}

/**
 * An update keeps the old value in `previous_client_secret`: each updated
 * client gets one line that says so and names the command that clears it.
 * `clearing` is the secret whose previous value this run clears next, which
 * needs no such line.
 *
 * `unhashed` and `hashed` belong to `secretStorage: sha256`: a client whose
 * secret is the one 1Password has, in columns that hold (a preview) or held
 * (`--apply`) plaintext. Only the names of the columns are printed.
 *
 * `digest-kept` is a client that the push after a rotation left alone: its
 * row holds a digest, and the rotation.yaml of the run has no `secretStorage`
 * for it. Its one line says so and what to do; the run does not fail for it.
 */
function printOidcReconcile(results: OidcReconcileResult[], env: string, clearing?: string): void {
  if (results.length === 0) return
  console.log('\nOIDC Client Secrets:')
  const icons: Partial<Record<OidcReconcileResult['status'], string>> = { ok: '=', updated: '+', hashed: '+', drift: '!', unhashed: '!', 'digest-kept': '~' }
  for (const r of results) {
    const label = `  ${icons[r.status] ?? 'x'} ${r.clientId} (${r.secretName})`
    const columns = (r.unhashedColumns ?? []).join(' and ')
    const several = (r.unhashedColumns ?? []).length > 1
    if (r.status === 'ok') {
      console.log(`${label}: in sync`)
    } else if (r.status === 'updated') {
      console.log(`${label}: updated`)
      if (r.secretName !== clearing) console.log(`    ${keptPreviousNote(env, r.secretName)}`)
    } else if (r.status === 'drift') {
      console.log(`${label}: DRIFT (db != 1password)`)
    } else if (r.status === 'unhashed') {
      console.log(`${label}: in sync, NOT HASHED: ${columns} ${several ? 'hold' : 'holds'} plaintext, which --apply replaces in place with its sha256 digest`)
    } else if (r.status === 'hashed') {
      console.log(`${label}: hashed in place: ${columns} held plaintext, now replaced by its sha256 digest; the secret itself is unchanged`)
    } else if (r.status === 'digest-kept') {
      console.log(`${label}: left unchanged: the database holds a sha256 digest and this rotation.yaml has no secretStorage for the secret. `
        + `Add \`secretStorage: sha256\` to its entry; if this is the copy a schedule uses, run \`environment-manager schedule install ${env}\` again.`)
    } else {
      console.log(`${label}: ${r.status} — ${r.error}`)
    }
  }
  console.log()
}

function printRotation(results: RotationOutcome[]): void {
  console.log('\n' + '-'.repeat(60))
  console.log('Rotation Summary')
  console.log('-'.repeat(60))
  for (const r of results) {
    const icon = r.status === 'ok' ? '+' : r.status === 'error' ? 'x' : '~'
    const label = `${icon} ${r.name}/${r.env}`.padEnd(35)
    // For a database: the Neon branch whose role password is reset.
    const branch = r.branchId ? `branch ${r.branchId}` : ''
    if (r.status === 'ok') {
      console.log(`${label} ${'ok'.padEnd(9)}${branch}`.trimEnd())
    } else if (r.status === 'dry-run') {
      console.log(`${label} ${'dry-run'.padEnd(9)}${branch}`.trimEnd())
    } else if (r.status === 'skipped') {
      console.log(`${label} skipped  ${r.error ?? ''}`)
    } else {
      console.log(`${label} FAILED`)
      console.log(`  ${r.error}`)
    }
  }
  console.log('-'.repeat(60))
}

function printClaudeCodeReconcile(results: ClaudeCodeReconcileResult[]): void {
  if (results.length === 0) return
  console.log('\nClaude Code MCP Reconciliation:')
  for (const r of results) {
    const icon = r.status === 'ok' ? '=' : r.status === 'updated' ? '+' : 'x'
    const label = `${r.mcpServer} → ${r.target}`
    if (r.status === 'error') {
      console.log(`  ${icon} ${label}: ${r.error}`)
    } else {
      console.log(`  ${icon} ${label}: ${r.status}`)
    }
  }
}

function printStalenessWarnings(warnings: RotationStalenessWarning[]): void {
  if (warnings.length === 0) return
  console.log('\nRotation Staleness Warnings:')
  for (const w of warnings) {
    const age = w.daysSinceRotation === -1 ? 'never rotated' : `${w.daysSinceRotation}d since last rotation`
    console.log(`  ! ${w.name}: ${age} (interval: ${w.rotationIntervalDays}d)`)
  }
  console.log()
}

let warnedAboutServiceAccounts = false

/**
 * The service accounts on record. A record that cannot be read is a warning,
 * once, and counts as empty: it never stops a sync or a rotation.
 */
function knownServiceAccounts(root: string): ServiceAccountRecord[] {
  try {
    return loadServiceAccounts(root)
  } catch (err) {
    if (!warnedAboutServiceAccounts) {
      console.warn(`Warning: ${(err as Error).message}; superseded 1Password service accounts cannot be listed.`)
      warnedAboutServiceAccounts = true
    }
    return []
  }
}

/**
 * The accounts of `env` that a later rotation replaced and that can still be
 * used, beside the overdue warnings. `named` are those the lines above have
 * just said to revoke.
 */
function printSupersededAccounts(root: string, env: string, opts: { named?: string[]; indent?: string } = {}): void {
  const superseded = supersededServiceAccounts(knownServiceAccounts(root), new Date(), env)
    .filter((account) => !opts.named?.includes(account.accountName))
  const lines = supersededAccountLines(superseded, env)
  if (lines.length === 0) return
  // Set apart by blank lines, as the overdue warnings are; not inside the indented block of `schedule status`.
  if (opts.indent === undefined) console.log()
  for (const line of lines) console.log(`${opts.indent ?? ''}${line}`)
  if (opts.indent === undefined) console.log()
}

function printRender(result: RenderResult, outPath?: string): void {
  const secretSet = new Set(result.secretKeys)
  const total = Object.keys(result.env).length
  const summary = `${total} vars (${result.secretKeys.length} secret, ${result.literalKeys.length} literal)`
  console.log(outPath ? `Wrote ${summary} to ${outPath}` : `[DRY RUN] ${summary}:`)
  for (const key of Object.keys(result.env)) {
    console.log(`  ${key}=${secretSet.has(key) ? '******' : result.env[key]}`)
  }
}

const ENV_ARGUMENT = 'Environment: production, preview, or another name rotation.yaml uses (in a secret\'s `environments` or a database\'s `neon.branches`)'

// LegacyCommand parses and prints as commander 11 did; see commander-compat.ts.
// allowExcessArguments() comes before any command is added: each inherits it
// when it is created.
const program = new LegacyCommand()
  .name('environment-manager')
  .description('Declarative environment variable sync, secret rotation, and verification')
  .allowExcessArguments()
  .version(packageVersion())
  .addHelpText('after', `
Examples:
  environment-manager render production --dry-run     Preview production.manifest.yaml resolved (secrets masked)
  environment-manager render production --out .env    Write it to .env
  environment-manager verify production               Check GitHub Actions secrets match 1Password
  environment-manager sync production --apply         Push 1Password values to GitHub and OIDC clients
  environment-manager rotate production               Preview a rotation (add --apply to rotate; it asks first)

Run from the repo root. Config lives in .environment-manager/. A command that reads
rotation.yaml checks it first and lists what is wrong with it before it acts.`)
  .action(() => {
    program.help({ error: false })
  })

program
  .command('sync')
  .argument('<env>', ENV_ARGUMENT)
  .option('--apply', 'Actually reconcile (default is dry-run)', false)
  .description('Push 1Password values to GitHub Actions secrets, OIDC client databases and Claude Code settings (preview unless --apply)')
  .addHelpText('after', `
An OIDC client database is given the value 1Password has, or, for a secret with
\`secretStorage: sha256\`, its digest as sha256:<hex>. For such a secret --apply
also replaces a plaintext the database still holds, in client_secret or
previous_client_secret, with its digest, in place; a preview reports it as
NOT HASHED.

With \`fingerprintKey\` in rotation.yaml, the fingerprint beside each GitHub
secret is keyed and starts with fp2:. A fingerprint from before the key starts
with fp: and a preview reports it as OLD FORMAT; --apply rewrites the secret
and its fingerprint. A key that cannot be read stops the command before it
writes anything: no fingerprint is made without it.

After the overdue warnings it lists the 1Password service accounts that a
rotation replaced and that are still valid; see \`mark-revoked --help\`.`)
  .action(async (env: string, opts: { apply: boolean }) => {
    const root = getRepoRoot()
    const rotationConfig = loadValidRotationConfig(root)
    const credentials = await bootstrapEnv(rotationConfig, env)
    const adapters = buildAdapters(credentials, { needsDb: usesNeon(rotationConfig), needsGithub: true })
    // Before the OIDC databases: an unreadable `fingerprintKey` ends the sync with nothing written.
    const fingerprintKey = await loadFingerprintKey(rotationConfig, rotationConfig.secrets, env, adapters)

    // OIDC client secrets: the database accepts both old and new secrets
    // before anything starts presenting the new one.
    const oidcResults = await reconcileOidcClients(rotationConfig, env, adapters, undefined, { dryRun: !opts.apply })
    printOidcReconcile(oidcResults, env)

    // A GitHub target that failed fails the sync (exit 1, after the rest
    // has run), in preview and --apply alike.
    const githubFailed = adapters.ciSecrets
      ? await syncGitHub(rotationConfig.secrets, env, adapters.ciSecrets, opts.apply, console.log, { fingerprintKey })
      : false

    // Reconcile Claude Code MCP server env vars / headers
    if (opts.apply) {
      const ccResults = await reconcileClaudeCode(rotationConfig.secrets, env, readOpField)
      printClaudeCodeReconcile(ccResults)

      // A scheduled rotation cannot reach the repository; refresh local settings tokens here.
      // An entry that names no settings file has none: its token is not even read for one.
      for (const secret of rotationConfig.secrets) {
        const settingsPath = secret.type === 'op-service-account' ? secret.opServiceAccount?.settingsLocalPath : undefined
        if (!settingsPath || !secret.onePassword || !secret.environments.includes(env)) continue
        const token = await readOpField(secret.onePassword.itemId, resolveOpField(secret.onePassword.field, env))
        const changed = writeSettingsToken(settingsPath, token)
        console.log(`  ${changed ? '~' : '='} ${settingsPath}: OP_SERVICE_ACCOUNT_TOKEN ${changed ? 'updated' : 'up to date'}`)
      }
    }

    // Check for stale external secrets that need manual rotation
    const stalenessWarnings = checkStaleness(rotationConfig.secrets, env, root)
    printStalenessWarnings(stalenessWarnings)
    // And for service accounts that a rotation replaced and nobody has revoked.
    printSupersededAccounts(root, env)

    if (githubFailed) {
      console.error('Error: one or more GitHub targets failed (see ERROR / x above).')
      process.exitCode = 1
    }
  })

program
  .command('rotate')
  .argument('<env>', ENV_ARGUMENT)
  .option('--apply', 'Actually rotate (default is dry-run); asks first unless --yes', false)
  .option('--yes', 'With --apply: rotate without asking. Required when not run from a terminal (cron, CI, a pipe)', false)
  .option('--service <name>', 'Rotate only this database, and no secret unless --secret names one')
  .option('--secret <name>', 'Rotate only this secret, and no database unless --service names one')
  .option('--mode <mode>', 'Without --service or --secret: db (every database), secrets (every secret), or all', 'all')
  .option('--due', 'Of what is selected, only what rotationIntervalDays says is due (what `schedule` runs)', false)
  .option('--notify', 'Post a desktop notification with the outcome (macOS)', false)
  .description('Rotate secrets and database passwords into 1Password, then push them to GitHub and OIDC client databases (preview unless --apply)')
  .option('--skip-sync', 'Skip the automatic reconcile after rotation', false)
  .option('--clear-previous', 'With --secret <name>, an idp-client secret: once its new value is in the database, clear the previous one, so the old value stops working. Not with --skip-sync', false)
  .addHelpText('after', `
For an op-service-account secret, --apply creates a 1Password service account
named <accountName>-<UTC date and time>, such as
my-app-automation-20261204T143544Z, and records its name, creation time and
expiry. The account it replaces stays valid until it expires: the output names
it, and so does the notification. Revoke it on 1Password.com, then run
\`mark-revoked\`. Accounts that were replaced and are still valid are listed after
the overdue warnings.

With \`fingerprintKey\` in rotation.yaml, --apply writes a keyed fingerprint
(fp2:) beside each GitHub secret it pushes. The key is read before anything is
rotated, and only when what is rotated has a GitHub target; a key that cannot
be read rotates nothing.`)
  .action(async (env: string, opts: {
    apply: boolean
    yes: boolean
    service?: string
    secret?: string
    mode: string
    due: boolean
    notify: boolean
    skipSync: boolean
    clearPrevious: boolean
  }) => {
    const root = getRepoRoot()
    // Set by runRotate as it goes, for a failure that ends it early: `previousCleared` once --clear-previous has
    // cleared, so that a failure after it is not reported as one before it; `revokeNote` once a service account
    // was created, so that the notification still names the account it replaced.
    const progress: RotateProgress = { previousCleared: false, revokeNote: '' }
    try {
      await runRotate(root, env, opts, progress)
    } catch (err) {
      if (err instanceof SnapshotNotApprovedError) {
        // Thrown before rotation.yaml is parsed: no credential was read, and nothing was started or contacted.
        console.error(`Error: ${err.message}`)
        console.error(`Nothing was rotated. Run \`environment-manager schedule install ${env}\` in the repository: it copies and approves the rotation.yaml there.`)
        if (opts.notify) {
          await notify('environment-manager', `Nothing rotated in ${env}: the schedule's copy of rotation.yaml is not the approved one. Run \`environment-manager schedule install ${env}\` in the repository.`)
        }
        process.exit(1)
      }
      console.error(`Rotation failed: ${describeError(err)}`)
      if (opts.clearPrevious && !progress.previousCleared) console.error('No previous client secret was cleared.')
      // The message can quote tool output; keep it out of Notification Center. The note is the tool's own text.
      if (opts.notify) await notify('environment-manager', `Rotation failed in ${env}. See the log.${progress.revokeNote ? ` ${progress.revokeNote}` : ''}`)
      process.exit(1)
    }
  })

interface RotateProgress {
  previousCleared: boolean
  /** The short form of the reminders about replaced service accounts, for the notification. Empty when there is none. */
  revokeNote: string
}

async function runRotate(root: string, env: string, opts: {
  apply: boolean
  yes: boolean
  service?: string
  secret?: string
  mode: string
  due: boolean
  notify: boolean
  skipSync: boolean
  clearPrevious: boolean
}, progress: RotateProgress): Promise<void> {
  // Throws for a rotation.yaml that is not valid, with every problem listed.
  // The LaunchAgent sets EM_SCHEDULED: its job runs in the snapshot `schedule
  // install` took, and goes no further than this line unless that copy is
  // still the approved one. Any other run reads the file as it is.
  const rotationConfig = loadValidRotationConfig(root, { approvedOnly: Boolean(process.env.EM_SCHEDULED) })

  // Throws for an environment rotation.yaml does not use, such as a mistyped
  // `prod`, before anything below loads a credential or reads the history.
  assertKnownEnvironment(rotationConfig, env)

  // Throws for a name rotation.yaml does not define, or a --mode that cannot
  // be meant, before anything below loads a credential. --due narrows it.
  const selection = selectRotationTargets(rotationConfig, opts)
  let dbs = selection.databases
  let secrets = selection.secrets

  // Throws for a --clear-previous that cannot do what it says: with
  // --skip-sync, without --secret, or for a secret that is not an idp-client
  // secret this run rotates in this environment.
  const clearTarget = opts.clearPrevious ? clearPreviousTarget(rotationConfig, env, opts) : undefined

  if (opts.due) {
    const state = loadRotationState(root)
    const key = (item: { name: string }) => rotationKey(env, item.name)
    // A database with no branch for this environment is never due: it has no
    // history here only because it is never rotated here.
    dbs = selectDue(dbs.filter((db) => neonBranchId(db, env) !== undefined), state, new Date(), key)
    secrets = selectDue(secrets.filter((s) => rotatesSecret(s, env)), state, new Date(), key)
    printStalenessWarnings(checkStaleness(rotationConfig.secrets, env, root))
    printSupersededAccounts(root, env)
    if (dbs.length === 0 && secrets.length === 0) {
      console.log(`${new Date().toISOString()} nothing due for rotation in ${env}`)
    } else {
      console.log(`${new Date().toISOString()} due in ${env}: ${[...dbs, ...secrets].map((i) => i.name).join(', ')}`)
    }
  }
  const nothingDue = opts.due && dbs.length === 0 && secrets.length === 0

  // The previous client secret is cleared only behind a rotation of this run:
  // with --due, a secret that is not due is not rotated, and nothing of it is cleared.
  const pendingClear = clearTarget && secrets.includes(clearTarget) ? clearTarget : undefined
  if (clearTarget && !pendingClear) {
    // Said in so many words: the flag was asked for, and the run exits 0 without having done it.
    console.log(`--clear-previous: ${clearTarget.name} is not due in ${env}, so it is not rotated and its previous client secret is not cleared. Leave out --due to rotate it now.`)
  }
  const clearLabel = pendingClear ? `${pendingClear.oidcClientId} (${pendingClear.name})` : ''

  // --apply says what it is about to rotate and, in a terminal, asks, before
  // anything below loads a credential. Where nobody can be asked it needs
  // --yes, also with nothing selected or due: EM_SCHEDULED does not replace it.
  if (opts.apply) {
    const plan = planRotation(dbs, secrets, env)
    if (!nothingDue) {
      const clear = pendingClear && { secretName: pendingClear.name, clientId: pendingClear.oidcClientId }
      for (const line of formatRotationPlan(plan, env, clear)) console.log(line)
    }
    const confirmation = await confirmRotation(plan.length, env, opts)
    // A no and nobody to ask leave by the same door: nothing below runs for either.
    if (confirmation !== 'confirmed') {
      console.error(confirmationRefusal(confirmation))
      if (confirmation === 'needs-yes' && opts.notify) {
        await notify('environment-manager', `Nothing rotated in ${env}: the command needs --yes. See the log.`)
      }
      process.exit(1)
    }
  }

  if (nothingDue) return

  const credentials = await bootstrapEnv(rotationConfig, env)
  const adapters = buildAdapters(credentials, { needsDb: usesNeon(rotationConfig), needsGithub: true })

  // The push at the end fingerprints what was rotated. Read `fingerprintKey`
  // now, when that push will have a GitHub target to check, so that a key
  // that cannot be read rotates nothing; a preview and --skip-sync push nothing.
  // The push goes by name, as below: it takes every secret named like
  // something this run rotated, which a database can be too.
  const rotatable = new Set([
    ...dbs.filter((db) => neonBranchId(db, env) !== undefined),
    ...secrets.filter((s) => rotatesSecret(s, env)),
  ].map((item) => item.name))
  const pushed = opts.apply && !opts.skipSync ? rotationConfig.secrets.filter((s) => rotatable.has(s.name)) : []
  const fingerprintKey = await loadFingerprintKey(rotationConfig, pushed, env, adapters)

  const dryRun = !opts.apply
  const allResults: RotationOutcome[] = []
  for (const db of dbs) {
    // A database with no branch for this environment comes back as skipped.
    allResults.push(...await rotateDatabase(db, env, adapters, dryRun))
  }
  // A new service account is named apart from those on record, and the one
  // it replaces is the last of them for the same secret.
  const serviceAccounts = dryRun ? [] : knownServiceAccounts(root)
  const reminders: SupersededReminder[] = []
  const printReminders = (): void => {
    for (const reminder of reminders) {
      for (const line of reminder.lines) console.log(line)
    }
  }
  try {
    for (const secret of secrets) {
      const outcomes = await rotateSecret(secret, env, adapters, dryRun, {
        accountNamesInUse: serviceAccounts.map((account) => account.accountName),
      })
      allResults.push(...outcomes)
      for (const { serviceAccount: created } of outcomes) {
        if (!created) continue
        // The token is stored. Record the account at once, before a later
        // rotation of this run can fail; a record that cannot be written is
        // not a reason to fail a rotation that is done.
        try {
          recordServiceAccount(root, env, secret.name, created)
        } catch (err) {
          console.warn(`Warning: could not record the new service account in ${serviceAccountsFile(root)} (${(err as Error).message}). `
            + `The list of superseded accounts will not show the account it replaced, nor ${created.accountName} once a rotation replaces it.`)
        }
        const earlier = serviceAccounts.filter((account) => account.env === env && account.secret === secret.name)
        reminders.push(supersededReminder(env, secret.name, secret.opServiceAccount!.accountName, created, earlier))
        progress.revokeNote = reminders.flatMap((reminder) => reminder.notification ?? []).join(' ')
        serviceAccounts.push({ env, secret: secret.name, ...created })
      }
    }
  } catch (err) {
    // A later secret ended the run before its summary. The accounts created
    // before it are in use, and the ones they replaced still work: say so all the same.
    printReminders()
    throw err
  }

  printRotation(allResults)

  // A rotation does not end the account it replaces: say which one that is.
  printReminders()
  const revokeNote = progress.revokeNote

  if (pendingClear && dryRun) {
    console.log(`--clear-previous: with --apply, the previous client secret of ${clearLabel} is cleared once the new value is in the database.`)
    console.log('Clients that still use the old value stop authenticating then.')
  }

  if (!opts.due) {
    // Check for stale external secrets that need manual rotation
    printStalenessWarnings(checkStaleness(rotationConfig.secrets, env, root))
    // The earlier ones; what this run replaced is named above.
    printSupersededAccounts(root, env, { named: reminders.flatMap((reminder) => reminder.named ?? []) })
  }

  // Record successful rotations, even when others failed, so a retry only
  // redoes what is still due.
  if (opts.apply) {
    for (const r of allResults) {
      if (r.status === 'ok') recordRotation(root, rotationKey(env, r.name))
    }
  }

  const failed = allResults.filter((r) => r.status === 'error')
  if (failed.length) {
    // The reconcile below is not reached, so the database keeps both values.
    if (pendingClear && opts.apply) console.error(`The previous client secret of ${clearLabel} was not cleared.`)
    if (opts.notify) {
      await notify('environment-manager', `Rotation failed in ${env}: ${failed.map((r) => r.name).join(', ')}. See the log.${revokeNote ? ` ${revokeNote}` : ''}`)
    }
    process.exit(1)
  }

  // After a successful rotation, reconcile OIDC + GitHub secrets so the OIDC
  // database and CI never drift from 1Password.
  let clearFailure: string | undefined
  if (opts.apply && !opts.skipSync) {
    console.log('\n' + '='.repeat(60))
    console.log('Pushing rotated values to OIDC client databases and GitHub...')
    console.log('='.repeat(60) + '\n')

    // What this run rotated, by name. Every OIDC client of the environment is
    // reconciled, as `sync --apply` would; the names are for one case, a row
    // that holds a digest under a rotation.yaml without `secretStorage`: the
    // secret itself is written over it only when this run rotated that secret.
    const rotated = new Set(allResults.filter((r) => r.status === 'ok').map((r) => r.name))
    const oidcResults = await reconcileOidcClients(rotationConfig, env, adapters, undefined, { rotated })
    printOidcReconcile(oidcResults, env, pendingClear?.name)

    // --clear-previous: only once the database holds the new value. A client
    // the reconcile could not update keeps both of its values.
    if (pendingClear) {
      const reconciled = oidcResults.find((r) => r.secretName === pendingClear.name)
      // `hashed` is a value that was in place already, in a column that held plaintext.
      if (reconciled?.status === 'updated' || reconciled?.status === 'ok' || reconciled?.status === 'hashed') {
        const cleared = await clearPreviousClientSecret(rotationConfig, env, pendingClear, adapters, undefined, { apply: true })
        if (cleared.status === 'cleared') {
          progress.previousCleared = true
          console.log(`  - ${clearLabel}: previous client secret cleared; the old value no longer works\n`)
        } else {
          clearFailure = cleared.error ?? cleared.status
          console.error(`  x ${clearLabel}: previous client secret NOT cleared: ${clearFailure}`)
          console.error(`    The old value may still work. To try again: \`${clearPreviousCommand(env, pendingClear.name)}\`\n`)
        }
      } else {
        clearFailure = 'the new value did not reach the database'
        console.error(`  x ${clearLabel}: previous client secret NOT cleared: ${clearFailure}`)
        console.error(`    The old value may still work. Run \`environment-manager sync ${env} --apply\` to write the new value, then \`${clearPreviousCommand(env, pendingClear.name)}\`\n`)
      }
    }

    if (adapters.ciSecrets) {
      // Only what this run rotated: a config change cannot widen a scheduled run's reach.
      const ghResults = await reconcileGitHubSecrets(
        rotationConfig.secrets.filter((s) => rotated.has(s.name)), env, adapters.ciSecrets, undefined, { fingerprintKey },
      )
      printGitHubReconcile(ghResults)
    }

    console.log('\n' + '='.repeat(60))
    console.log('Rotation complete. Re-render any .env files (environment-manager render)')
    console.log('so services pick up the rotated values.')
    console.log('='.repeat(60))
  }

  const rotated = allResults.filter((r) => r.status === 'ok').map((r) => r.name)
  if (opts.notify && opts.apply && rotated.length) {
    // A scheduled run leaves a settings file in the repository alone: only an entry that names one needs the sync.
    const needsSync = process.env.EM_SCHEDULED
      && secrets.some((x) => x.type === 'op-service-account' && x.opServiceAccount?.settingsLocalPath && rotated.includes(x.name))
    const clearNote = !pendingClear ? ''
      : clearFailure ? `. The previous client secret of ${pendingClear.name} was NOT cleared: see the log`
        : `. The previous client secret of ${pendingClear.name} was cleared`
    const syncNote = needsSync ? `. Run \`environment-manager sync ${env} --apply\` in the repository.` : ''
    // The short form of what the log says about the service account a rotation replaced. Names only: no token.
    const revoke = revokeNote ? `${syncNote ? '' : '.'} ${revokeNote}` : ''
    await notify('environment-manager', `Rotated in ${env}: ${rotated.join(', ')}${clearNote}${syncNote}${revoke}`)
  }

  // The rotation itself is done and recorded; what was asked for with --clear-previous is not.
  if (clearFailure) process.exit(1)
}

program
  .command('clear-previous')
  .argument('<env>', ENV_ARGUMENT)
  .argument('<secret>', 'Name of an idp-client secret from rotation.yaml')
  .option('--apply', 'Actually clear (default is dry-run)', false)
  .description('Clear the previous OIDC client secret that a rotation kept in the database, so the old value stops working (preview unless --apply)')
  .addHelpText('after', `
A rotation moves a client's old secret to previous_client_secret, and a provider
that checks both columns keeps accepting it. This sets that column to NULL and
leaves client_secret alone. Clients that still use the old value stop
authenticating, so give them the new one first.

It clears only when the database holds the value 1Password has. On drift it
clears nothing: run \`sync <env> --apply\` first. To rotate and clear in one
step: rotate <env> --apply --secret <secret> --clear-previous

For a secret with \`secretStorage: sha256\` the database holds a digest, and
"holds the value" means the digest of the value 1Password has.`)
  .action(async (env: string, name: string, opts: { apply: boolean }) => {
    const root = getRepoRoot()
    const rotationConfig = loadValidRotationConfig(root)
    // Both throw before a credential is loaded: for an environment or a name
    // rotation.yaml does not have, and for a secret that is not an idp-client
    // secret of this environment.
    assertKnownEnvironment(rotationConfig, env)
    const secret = findIdpClientSecret(rotationConfig, env, name)

    const credentials = await bootstrapEnv(rotationConfig, env)
    const adapters = buildAdapters(credentials, { needsDb: true })

    const result = await clearPreviousClientSecret(rotationConfig, env, secret, adapters, undefined, { apply: opts.apply })
    const label = `${result.clientId} (${result.secretName})`
    if (result.status === 'cleared') {
      console.log(`  - ${label}: previous client secret cleared in ${env}; the old value no longer works`)
      return
    }
    if (result.status === 'dry-run') {
      console.log(`[DRY RUN] ${label}: the database holds the value 1Password has, so --apply would clear previous_client_secret in ${env}.`)
      console.log('Clients that still use the old value stop authenticating once it is cleared.')
      return
    }
    if (result.status === 'drift') {
      console.error(`Error: ${label}: ${result.error} (drift), so the new value is not in place.`)
      console.error(`Nothing was cleared. Run \`environment-manager sync ${env} --apply\` first, then this command again.`)
    } else {
      console.error(`Error: ${label}: ${result.error}`)
      console.error('Nothing was cleared.')
    }
    process.exit(1)
  })

program
  .command('record')
  .argument('<env>', ENV_ARGUMENT)
  .argument('<name>', 'Secret or database name from rotation.yaml')
  .description('Record that a credential was rotated by hand, restarting its rotationIntervalDays clock')
  .action((env: string, name: string) => {
    const root = getRepoRoot()
    const config = loadValidRotationConfig(root)
    assertKnownEnvironment(config, env)
    const known = [...config.databases, ...config.secrets].some((i) => i.name === name)
    if (!known) {
      console.error(`Error: "${name}" is not a database or secret in rotation.yaml`)
      process.exit(1)
    }
    recordRotation(root, rotationKey(env, name))
    console.log(`Recorded ${name} as rotated in ${env} now.`)
  })

program
  .command('mark-revoked')
  .argument('<env>', 'The environment the service account was created for')
  .argument('<secret>', 'Name of the op-service-account secret the account was created for')
  .argument('<account-name>', 'Name of the service account, as `rotate` and the list of superseded accounts print it')
  .description('Record that a superseded 1Password service account was revoked on 1Password.com, which takes it off the list of superseded accounts')
  .addHelpText('after', `
Rotating an op-service-account secret creates a new service account and leaves
the one it replaces valid until it expires. \`rotate\`, \`sync\` and \`schedule status\`
list such accounts until they expire or are marked here.

Revoke the account on 1Password.com first. This command only edits the record,
service-accounts.json, beside the rotation history: it revokes nothing, does not
check with 1Password that the account is gone, and never runs \`op\`. It does not
read rotation.yaml either, so it works for a secret that is no longer defined.`)
  .action((env: string, secret: string, accountName: string) => {
    const root = getRepoRoot()
    const result = markServiceAccountRevoked(root, env, secret, accountName)
    if (result.status === 'not-found') {
      console.error(`Error: no service account "${accountName}" is on record for ${secret} in ${env}.`)
      console.error(result.known.length
        ? `On record for ${secret} in ${env}: ${result.known.join(', ')}`
        : `Nothing is on record for ${secret} in ${env}: check the two names, and run this in the repository the account was created from.`)
      console.error('Nothing was changed.')
      process.exit(1)
    }
    if (result.status === 'already-marked') {
      console.log(`${accountName} (${secret}, ${env}) was already marked as revoked, on ${result.revokedAt!.slice(0, 10)}.`)
      return
    }
    console.log(`Marked ${accountName} (${secret}, ${env}) as revoked: it is off the list of superseded accounts.`)
    console.log('Only the record was changed. Nothing was revoked or checked with 1Password: revoke the account on 1Password.com if you have not.')
  })

const schedule = program
  .command('schedule')
  .description('Run `rotate <env> --due --apply --yes` at login and daily via a macOS LaunchAgent')

schedule
  .command('install')
  .argument('<env>', ENV_ARGUMENT)
  .option('--hour <hour>', 'Hour of day (0-23) for the daily run', '10')
  .description('Install (or refresh) the LaunchAgent for this repo and environment, pinned to this release and to rotation.yaml as it is now')
  .action(async (env: string, opts: { hour: string }) => {
    const hour = Number.parseInt(opts.hour, 10)
    if (!(hour >= 0 && hour <= 23)) {
      console.error('Error: --hour must be 0-23')
      process.exit(1)
    }
    const root = getRepoRoot()
    // The job runs `rotate <env>` once right away: refuse a config or a name it
    // would refuse, before the config is copied or anything is installed. What
    // is copied and approved are the bytes that were checked here: the file is
    // not read a second time.
    const { config, bytes } = readValidRotationConfig(root)
    assertKnownEnvironment(config, env)
    const result = await installSchedule(root, env, bytes, hour)
    console.log(`Installed ${result.label}`)
    console.log(`  runs:  ${result.command.join(' ')}`)
    console.log(`  when:  at login, and daily at ${String(hour).padStart(2, '0')}:00`)
    console.log(`  log:   ${result.logPath}`)
    console.log(`  plist: ${result.plistPath}`)
    console.log(`  data:  ${result.dataPath}`)
    console.log('It runs once now. It uses the copy of rotation.yaml taken just now, and rotates nothing if that')
    console.log('copy is changed: re-run install after changing rotation.yaml or upgrading this package.')
  })

schedule
  .command('uninstall')
  .argument('<env>', 'The environment the LaunchAgent was installed for')
  .description('Remove the LaunchAgent for this repo and environment')
  .action(async (env: string) => {
    const { label, removed } = await uninstallSchedule(getRepoRoot(), env)
    console.log(removed ? `Removed ${label}` : `${label} was not installed`)
  })

schedule
  .command('status')
  .argument('<env>', 'The environment the LaunchAgent was installed for')
  .description('Show whether the LaunchAgent is installed, its pinned release, whether rotation.yaml or the schedule\'s copy of it changed since install, and recent log lines')
  .addHelpText('after', `
After the intervals it lists the 1Password service accounts that a rotation
replaced and that are still valid; see \`mark-revoked --help\`.`)
  .action(async (env: string) => {
    const root = getRepoRoot()
    // The intervals below are read from rotation.yaml: refuse one that is not valid first.
    const config = loadValidRotationConfig(root)
    const s = await scheduleStatus(root, env)
    console.log(`${s.label}: ${s.installed ? (s.loaded ? 'installed, loaded' : 'installed, NOT loaded') : 'not installed'}`)
    const current = packageVersion()
    if (s.pinnedVersion) {
      console.log(`  pinned release: ${s.pinnedVersion}${s.pinnedVersion === current ? '' : ` (this is ${current}; re-run install to move the pin)`}`)
    }
    if (s.lastExitCode) console.log(`  last exit code: ${s.lastExitCode}`)
    // The schedule's own copy and the repository's file, each against what install approved.
    for (const line of driftLines(s, current)) console.log(`  ${line}`)
    console.log(`  log: ${s.logPath}`)
    for (const line of s.logTail) console.log(`    ${line}`)

    const state = loadRotationState(root)
    const here = inEnvironment(config, env)
    const scheduled = [...here.databases, ...here.secrets].filter((i) => i.rotationIntervalDays)
    if (scheduled.length) {
      console.log('  intervals:')
      for (const i of scheduled) {
        const last = state.lastRotated[rotationKey(env, i.name)]
        console.log(`    ${i.name}: every ${i.rotationIntervalDays}d, last ${last ? last.slice(0, 10) : 'never'}`)
      }
    }
    // Service accounts that a rotation, scheduled or not, replaced and that are still valid.
    printSupersededAccounts(root, env, { indent: '  ' })
  })

program
  .command('verify')
  .argument('<env>', ENV_ARGUMENT)
  .description('Verify GitHub Actions secrets match 1Password values via fingerprint comparison')
  .addHelpText('after', `
GitHub does not give a secret back, so each one has a fingerprint of its value
in a variable named <SECRET>__FINGERPRINT, which \`sync --apply\` and
\`rotate --apply\` write. This compares it with the fingerprint of the value
1Password has, and exits 1 unless every target is OK.

With \`fingerprintKey\` in rotation.yaml the fingerprint is keyed and starts
with fp2:, and the key is read from 1Password. A fingerprint from before the
key starts with fp: and is reported as OLD FORMAT, not as a mismatch: run
\`sync <env> --apply\` to rewrite the secret and its fingerprint. A key that
cannot be read is an error: no fingerprint is made without it.`)
  .action(async (env: string) => {
    const root = getRepoRoot()
    const rotationConfig = loadValidRotationConfig(root)
    const credentials = await bootstrapEnv(rotationConfig, env)
    const adapters = buildAdapters(credentials, { needsGithub: true })

    if (!adapters.ciSecrets) {
      console.error('Error: a GitHub token is required for verify: set GITHUB_TOKEN or log in with `gh auth login`')
      process.exit(1)
    }

    const fingerprintKey = await loadFingerprintKey(rotationConfig, rotationConfig.secrets, env, adapters)
    const results = await verifyGitHubSecrets(rotationConfig.secrets, env, adapters.ciSecrets, { fingerprintKey })
    printGitHubVerification(results)

    if (results.length === 0) {
      console.log('No GitHub secrets configured for this environment.')
      return
    }

    const hasIssues = results.some((r) => r.status !== 'ok')
    if (hasIssues) {
      process.exit(1)
    }
  })

program
  .command('render')
  .argument('<name>', 'Manifest name: .environment-manager/<name>.manifest.yaml')
  .option('--out <path>', 'Output .env path', './.env')
  .option('--project <name>', 'Merge this project block on top of shared')
  .option('--dry-run', 'Resolve and list keys (secrets masked) without writing', false)
  .description('Render a .env file from a manifest, resolving op:// references from 1Password')
  .action(async (name: string, opts: { out: string; project?: string; dryRun: boolean }) => {
    const root = getRepoRoot()
    // Resolution only needs 1Password (`op` must be authenticated: desktop app
    // locally, or OP_SERVICE_ACCOUNT_TOKEN in CI). No DB or GitHub adapters, so we
    // construct the secret store directly rather than via buildAdapters().
    const manifest = loadManifest(root, name)
    const secrets = new OnePasswordSecretStore()
    const result = await computeRender(manifest, { project: opts.project, secrets })
    if (opts.dryRun) {
      printRender(result)
      return
    }
    writeEnvFile(opts.out, result.env, name)
    printRender(result, opts.out)
  })

program.parseAsync().catch((err) => {
  console.error(`Error: ${describeError(err)}`)
  // biome-ignore lint/nursery/noProcessEnv: CLI entry point reads env vars directly
  if (process.env.EM_DEBUG && err instanceof Error) console.error(err.stack)
  process.exit(1)
})
