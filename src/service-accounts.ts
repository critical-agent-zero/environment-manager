import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { shellWord } from './clear-previous.js'
import { stateFile } from './rotation-state.js'
import type { CreatedServiceAccount } from './types.js'

/**
 * One 1Password service account that `rotate` created, as service-accounts.json
 * keeps it. The record has names and times only, never a token.
 */
export interface ServiceAccountRecord extends CreatedServiceAccount {
  env: string
  /** The name of the `op-service-account` secret in rotation.yaml. */
  secret: string
  /** When `mark-revoked` was run for the account. Nothing is checked with 1Password. */
  revokedAt?: string
}

/**
 * Where the accounts are recorded: service-accounts.json, beside the rotation
 * history, so the scheduled job (which is given `EM_STATE_FILE`) and a run in
 * the repository share it. It is a file of its own because a release that
 * does not know it rewrites the history file with the keys it knows.
 */
export function serviceAccountsFile(repoRoot: string): string {
  return join(dirname(stateFile(repoRoot)), 'service-accounts.json')
}

const isText = (value: unknown): value is string => typeof value === 'string'

function isRecord(value: unknown): value is ServiceAccountRecord {
  if (typeof value !== 'object' || value === null) return false
  const account = value as Record<string, unknown>
  return isText(account.env) && isText(account.secret) && isText(account.accountName) && isText(account.createdAt)
    && isText(account.expiresIn)
    && (account.expiresAt === null || account.expiresAt === undefined || isText(account.expiresAt))
    && (account.revokedAt === undefined || isText(account.revokedAt))
}

/**
 * The recorded accounts, oldest first; none when there is no file yet. Throws
 * for a file that cannot be read or is not such a record, naming it: a caller
 * that writes must not replace what it could not read.
 */
export function loadServiceAccounts(repoRoot: string): ServiceAccountRecord[] {
  const path = serviceAccountsFile(repoRoot)
  let text: string
  try {
    text = readFileSync(path, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error(`cannot read ${path}: ${(err as Error).message}`)
  }
  let accounts: unknown
  try {
    accounts = JSON.parse(text)?.accounts
  } catch {
    throw new Error(`${path} is not valid JSON`)
  }
  if (!Array.isArray(accounts) || !accounts.every(isRecord)) {
    throw new Error(`${path} is not a record of service accounts`)
  }
  return accounts
}

function saveServiceAccounts(repoRoot: string, accounts: ServiceAccountRecord[]): void {
  const path = serviceAccountsFile(repoRoot)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  // Written beside the record and moved over it. A run that is stopped
  // halfway leaves the record as it was: half a file would be one the tool
  // does not understand, which no later run replaces.
  const draft = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(draft, JSON.stringify({ accounts }, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 })
    // `mode` above only counts for a new file.
    chmodSync(draft, 0o600)
    renameSync(draft, path)
  } catch (err) {
    rmSync(draft, { force: true })
    throw err
  }
}

/**
 * Appends an account that was just created to the record. Only the six keys
 * below are written, whatever else `created` carries. Throws when the record
 * cannot be read or written; the file is then left as it was.
 */
export function recordServiceAccount(repoRoot: string, env: string, secret: string, created: CreatedServiceAccount): void {
  const accounts = loadServiceAccounts(repoRoot)
  accounts.push({
    env,
    secret,
    accountName: created.accountName,
    createdAt: created.createdAt,
    expiresIn: created.expiresIn,
    expiresAt: created.expiresAt,
  })
  saveServiceAccounts(repoRoot, accounts)
}

/** `valid` unless the account is marked as revoked or its known expiry has passed. An unknown expiry never passes. */
export function serviceAccountState(account: ServiceAccountRecord, now: Date): 'valid' | 'expired' | 'revoked' {
  if (account.revokedAt) return 'revoked'
  if (account.expiresAt && Date.parse(account.expiresAt) <= now.getTime()) return 'expired'
  return 'valid'
}

/**
 * The accounts a later rotation replaced that can still be used: every
 * account of a secret in an environment but the last one recorded, which is
 * the one in use, less those that have expired or are marked as revoked.
 * With `env`, only those of that environment.
 */
export function supersededServiceAccounts(accounts: ServiceAccountRecord[], now: Date, env?: string): ServiceAccountRecord[] {
  const key = (account: ServiceAccountRecord) => JSON.stringify([account.env, account.secret])
  const inUse = new Map<string, ServiceAccountRecord>()
  for (const account of accounts) inUse.set(key(account), account)
  return accounts.filter((account) => (env === undefined || account.env === env)
    && inUse.get(key(account)) !== account
    && serviceAccountState(account, now) === 'valid')
}

/**
 * - `marked`: the account is now marked as revoked, at `revokedAt`.
 * - `already-marked`: it was marked before, at `revokedAt`; nothing was written.
 * - `not-found`: no account of that name is on record for the secret in the
 *   environment; nothing was written.
 *
 * `known` are the names that are on record there.
 */
export interface MarkRevokedResult {
  status: 'marked' | 'already-marked' | 'not-found'
  revokedAt?: string
  known: string[]
}

/**
 * Marks one recorded account as revoked, which takes it off the list of
 * superseded accounts. It edits the record and nothing else: the account is
 * neither revoked nor looked up at 1Password, and `op` is not started.
 */
export function markServiceAccountRevoked(
  repoRoot: string,
  env: string,
  secret: string,
  accountName: string,
  now: Date = new Date(),
): MarkRevokedResult {
  const accounts = loadServiceAccounts(repoRoot)
  const there = accounts.filter((account) => account.env === env && account.secret === secret)
  const known = there.map((account) => account.accountName)
  const named = there.filter((account) => account.accountName === accountName)
  if (named.length === 0) return { status: 'not-found', known }

  const unmarked = named.filter((account) => !account.revokedAt)
  if (unmarked.length === 0) return { status: 'already-marked', revokedAt: named[0].revokedAt, known }

  const revokedAt = now.toISOString()
  for (const account of unmarked) account.revokedAt = revokedAt
  saveServiceAccounts(repoRoot, accounts)
  return { status: 'marked', revokedAt, known }
}

/** The day of an ISO 8601 time, in UTC. */
const day = (iso: string): string => iso.slice(0, 10)

/** When an account expires. An `expiresIn` the tool could not parse is shown as rotation.yaml had it, with the day of creation. */
export function describeExpiry(account: CreatedServiceAccount): string {
  return account.expiresAt
    ? `expires ${day(account.expiresAt)}`
    : `created ${day(account.createdAt)}, expiresIn: ${account.expiresIn}`
}

/** The command that takes one account off the list, once it has been revoked on 1Password.com. */
export function markRevokedCommand(env: string, secret: string, accountName: string): string {
  return `environment-manager mark-revoked ${shellWord(env)} ${shellWord(secret)} ${shellWord(accountName)}`
}

/**
 * The list `sync`, `rotate` and `schedule status` print: the superseded
 * accounts of `env` that are still valid, as `supersededServiceAccounts`
 * returns them. No lines when there are none.
 */
export function supersededAccountLines(superseded: ServiceAccountRecord[], env: string): string[] {
  if (superseded.length === 0) return []
  return [
    'Superseded 1Password service accounts, still valid:',
    ...superseded.map((account) => `  ! ${account.accountName} (${account.secret}): ${describeExpiry(account)}`),
    `  Revoke each on 1Password.com, then run \`environment-manager mark-revoked ${shellWord(env)} <secret> <account-name>\` to take it off this list.`,
  ]
}

export interface SupersededReminder {
  /** What `rotate` prints under its summary. */
  lines: string[]
  /** The short form for the notification. Undefined when the replaced account can no longer be used. */
  notification?: string
  /** The recorded account the lines say to revoke, so that the list printed after them does not repeat it. */
  named?: string
}

/**
 * What `rotate` says after it created an account: its name and expiry, and
 * the account it replaces, which the rotation leaves valid. `earlier` are the
 * accounts on record for the same secret and environment, oldest first; the
 * last of them is the one replaced. With none, the account being replaced was
 * never recorded, and `baseName`, the configured `accountName`, is what there
 * is to look for.
 */
export function supersededReminder(
  env: string,
  secret: string,
  baseName: string,
  created: CreatedServiceAccount,
  earlier: ServiceAccountRecord[],
  now: Date = new Date(),
): SupersededReminder {
  const lines = [`1Password service account of ${secret}: created ${created.accountName} (${describeExpiry(created)}).`]
  const replaced = earlier.at(-1)
  if (!replaced) {
    lines.push(
      `  ! No earlier account of ${secret} is on record for ${env}. If there is one, its name is or begins with "${baseName}",`,
      '    and it still works until it expires: revoke it on 1Password.com.',
    )
    return { lines, notification: `Revoke the old 1Password service account, named ${baseName}, on 1Password.com.` }
  }

  const state = serviceAccountState(replaced, now)
  if (state === 'revoked') {
    lines.push(`  = It replaces ${replaced.accountName}, which is marked as revoked.`)
    return { lines }
  }
  if (state === 'expired') {
    lines.push(`  = It replaces ${replaced.accountName}, which expired on ${day(replaced.expiresAt!)}.`)
    return { lines }
  }
  lines.push(
    `  ! It replaces ${replaced.accountName}, which still works: ${describeExpiry(replaced)}.`,
    `    Revoke it on 1Password.com, then run \`${markRevokedCommand(env, secret, replaced.accountName)}\`.`,
  )
  return {
    lines,
    notification: `Revoke the old 1Password service account ${replaced.accountName} on 1Password.com.`,
    named: replaced.accountName,
  }
}
