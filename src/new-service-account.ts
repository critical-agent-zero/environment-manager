/**
 * The name and the expiry of a 1Password service account that `rotate`
 * creates. Nothing here reads a file or starts a program.
 */

const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
}

/** `at` in UTC, as `20261204T143544Z`: only characters any name can hold. */
function utcStamp(at: Date): string {
  return at.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '')
}

/**
 * The name of the account a rotation creates: `baseName`, which is
 * `opServiceAccount.accountName`, a `-` and the UTC date and time. Every
 * rotation so gets a name of its own, and the account it replaces can be told
 * from it on 1Password.com.
 *
 * `inUse` are names that exist already. Two rotations in one second would
 * share a name: the later one gets `-2`, `-3` and so on after it.
 */
export function serviceAccountName(baseName: string, at: Date, inUse: Iterable<string> = []): string {
  const taken = new Set(inUse)
  const name = `${baseName}-${utcStamp(at)}`
  if (!taken.has(name)) return name
  let n = 2
  while (taken.has(`${name}-${n}`)) n++
  return `${name}-${n}`
}

/**
 * `expiresIn` in milliseconds, for a duration as `op service-account create
 * --expires-in` takes it: whole numbers of seconds, minutes, hours, days and
 * weeks, such as `90d`, `12w` or `1h30m`. Undefined for anything else, and
 * for a duration of nothing: the tool then shows `expiresIn` as written
 * and does not guess when the account expires.
 */
export function parseExpiresIn(expiresIn: string): number | undefined {
  const text = String(expiresIn)
  if (!/^(\d+[smhdw])+$/.test(text)) return undefined
  let ms = 0
  for (const [, amount, unit] of text.matchAll(/(\d+)([smhdw])/g)) {
    ms += Number(amount) * UNIT_MS[unit]
  }
  return ms > 0 && Number.isFinite(ms) ? ms : undefined
}

/** When an account created at `createdAt` expires, as ISO 8601; null when `expiresIn` cannot be parsed. */
export function serviceAccountExpiry(createdAt: Date, expiresIn: string): string | null {
  const ms = parseExpiresIn(expiresIn)
  if (ms === undefined) return null
  const expiry = new Date(createdAt.getTime() + ms)
  return Number.isNaN(expiry.getTime()) ? null : expiry.toISOString()
}
