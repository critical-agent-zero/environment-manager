import { posix, win32 } from 'node:path'
import { isMapping, neonBranchId, neonBranches } from './environments.js'
import { resolveOpField } from './op-field.js'
import { toolEnvNameProblem } from './resolve-tool-env.js'
import type { DatabaseRotationConfig, RotationConfig } from './types.js'

function list(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

const SECRET_TYPES = ['random', 'idp-client', 'external', 'op-service-account', 'github-pat']

/** The values of `secretStorage`. */
const SECRET_STORAGES = ['plaintext', 'sha256']

// ---------------------------------------------------------------------------
// What an identifier may look like. Each rule returns what is wrong with a
// value, to follow the key and the value in a message, or undefined.
// ---------------------------------------------------------------------------

type Rule = (value: string) => string | undefined

/** A GitHub owner or repository name: one URL path segment. */
const repoName: Rule = (value) =>
  /^[A-Za-z0-9._-]+$/.test(value) && value !== '.' && value !== '..'
    ? undefined
    : 'may only contain letters, digits, ".", "_" and "-", and cannot be "." or ".."'

/** A GitHub Actions secret name, as GitHub documents it. */
const secretName: Rule = (value) =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? undefined : 'may only contain letters, digits and "_", and cannot start with a digit'

/** A Neon project or branch id. */
const neonId: Rule = (value) => (/^[A-Za-z0-9-]+$/.test(value) ? undefined : 'may only contain letters, digits and "-"')

/**
 * A name with no fixed alphabet (a GitHub environment, a Postgres role) that
 * becomes one URL path segment. The adapters percent-encode it; `.` and `..`
 * cannot be encoded away, and a control character is never meant.
 */
const pathSegmentName: Rule = (value) =>
  value === '.' || value === '..' || /[\u0000-\u001f\u007f]/.test(value)
    ? 'cannot be "." or "..", or contain a control character'
    : undefined

/**
 * Text the commands print as it is: the name of an entry, and the id of an
 * OIDC client. A control character there, such as an escape sequence that
 * moves the cursor, could change what a list on the terminal shows. That
 * goes for the C1 controls, U+0080 to U+009F, as for the others: U+009B
 * starts an escape sequence by itself.
 */
const printedText: Rule = (value) => (/[\u0000-\u001f\u007f-\u009f]/.test(value) ? 'cannot contain a control character' : undefined)

/** A value that starts a positional argument of an `op` command. */
const opArgument: Rule = (value) => (value.startsWith('-') ? 'cannot start with "-", which `op` would read as an option' : undefined)

/** `owner/repo`: exactly two halves, each a `repoName`. */
const ownerAndRepo: Rule = (value) => {
  const halves = value.split('/')
  if (halves.length !== 2) return 'must be one owner and one repository, as `owner/repo`'
  const problem = halves.map(repoName).find((p) => p !== undefined)
  return problem === undefined ? undefined : `: the owner and the repository ${problem}`
}

/**
 * A key the tool sets in `~/.claude.json`. Assigning to `__proto__` sets no
 * key: the value would be reported as written and never reach the file.
 */
const jsonKey: Rule = (value) => (value === '__proto__' ? 'is not a key that can be set in ~/.claude.json' : undefined)

/**
 * A file the tool writes a token to. It must stay inside the repository the
 * command runs in: not absolute, and not climbing out with `..` once
 * normalised. A backslash counts as a separator, as it is one on Windows.
 */
const repositoryFile: Rule = (value) => {
  const normal = posix.normalize(value.replace(/\\/g, '/'))
  // `C:settings.json` is relative to the current directory of drive C, wherever that is.
  const absolute = posix.isAbsolute(value) || win32.isAbsolute(value) || /^[A-Za-z]:/.test(value)
  const outside = absolute || normal === '..' || normal.startsWith('../')
  const noFile = normal === '.' || normal.endsWith('/')
  return outside || noFile ? 'must be a relative path to a file inside the repository' : undefined
}

/**
 * Checks one text value. `key` is the path of the value inside its entry,
 * such as `github[0].owner`. A missing value is an error only when `required`.
 */
function checkText(
  errors: string[],
  where: string,
  key: string,
  value: unknown,
  options: { required?: boolean; rule?: Rule } = {},
): void {
  if (value === undefined) {
    if (options.required) errors.push(`${where}: ${key} is required`)
    return
  }
  if (typeof value !== 'string' || value === '') {
    errors.push(`${where}: ${key} must be a non-empty string`)
    return
  }
  const problem = options.rule?.(value)
  if (problem === undefined) return
  // JSON quoting keeps a control character in the value out of the terminal.
  errors.push(`${where}: ${key} ${JSON.stringify(value)}${problem.startsWith(':') ? '' : ' '}${problem}`)
}

/** `onePassword`: the item and the field both start an `op` argument. */
function checkOnePassword(errors: string[], where: string, onePassword: unknown): void {
  if (!isMapping(onePassword)) {
    errors.push(`${where}: onePassword must be a mapping with itemId and field`)
    return
  }
  checkText(errors, where, 'onePassword.itemId', onePassword.itemId, { required: true, rule: opArgument })
  checkText(errors, where, 'onePassword.field', onePassword.field, { required: true, rule: opArgument })
}

/**
 * What is wrong with a value that must be an op:// reference, to follow its
 * key in a message, or undefined. A literal value is refused: the file is
 * reviewed and committed, and must not hold the credential itself.
 */
function opReferenceProblem(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return 'has an empty value'
  if (typeof value !== 'string' || !value.startsWith('op://')) return 'must be an op:// reference, not a literal value'
  const segments = value.replace('op://', '').split('/')
  if (segments.length < 3) {
    return `op:// URI should have at least 3 path segments (vault/item/field), got ${segments.length}`
  }
  return undefined
}

/** How messages name an entry: by its name, quoted as JSON, or by its position when it has none. */
function entryLabel(kind: 'secret' | 'database', entry: Record<string, unknown>, index: number): string {
  return typeof entry.name === 'string' && entry.name !== '' ? `${kind} ${JSON.stringify(entry.name)}` : `${kind}s[${index}]`
}

/** A value of any type as a message shows it: text as it is, anything else as JSON. */
function shown(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)
}

/** The fewest random bytes a secret may ask `rotate` to generate. Without `byteLength` it generates 32. */
const MIN_BYTE_LENGTH = 16

/**
 * `byteLength` of a secret: how many random bytes `rotate` generates for it,
 * or how many characters with `format: alphanumeric`. It goes to the random
 * generator as it is, in the middle of a rotation: 0 would make an empty
 * secret, a small number one that can be guessed, and a value that is not a
 * whole number would end the run after databases were rotated and before
 * that was recorded. So it is a whole number of 16 or more, on any secret.
 */
function checkByteLength(errors: string[], where: string, value: unknown): void {
  if (value === undefined) return
  if (typeof value === 'number' && Number.isInteger(value) && value >= MIN_BYTE_LENGTH) return
  const given = typeof value === 'number' ? String(value) : JSON.stringify(value) ?? String(value)
  errors.push(`${where}: byteLength ${given} must be a whole number of ${MIN_BYTE_LENGTH} or more; leave it out for 32`)
}

/**
 * A database's Neon branches. Every branch id must look like one.
 * `neon.branches` must map environment names to branch ids and agree with
 * productionBranchId and previewBranchId, and the database needs at least one
 * branch. Two environments that are stored in the same 1Password field must
 * use the same branch, or rotating one would overwrite the other's
 * connection string.
 */
function validateDatabaseBranches(db: DatabaseRotationConfig, where: string): string[] {
  const errors: string[] = []
  const neon: Partial<DatabaseRotationConfig['neon']> = db.neon ?? {}

  for (const key of ['productionBranchId', 'previewBranchId'] as const) {
    const id: unknown = neon[key]
    if (id === undefined) continue
    if (typeof id !== 'string' || id === '') errors.push(`${where}: neon.${key} must be a branch id`)
    else checkText(errors, where, `neon.${key}`, id, { rule: neonId })
  }

  const branches: unknown = neon.branches
  if (branches !== undefined) {
    if (!isMapping(branches)) {
      return [...errors, `${where}: neon.branches must be a mapping from environment name to branch id`]
    }
    for (const [env, id] of Object.entries(branches)) {
      if (typeof id !== 'string' || id === '') errors.push(`${where}: neon.branches.${env} must be a branch id`)
      else checkText(errors, where, `neon.branches.${env}`, id, { rule: neonId })
    }
    for (const [env, key] of [['production', 'productionBranchId'], ['preview', 'previewBranchId']] as const) {
      const mapped = Object.hasOwn(branches, env) ? branches[env] : undefined
      const named = neon[key]
      if (typeof mapped === 'string' && mapped && typeof named === 'string' && named && mapped !== named) {
        errors.push(`${where}: neon.branches.${env} (${mapped}) and neon.${key} (${named}) name different branches; keep one`)
      }
    }
  }
  if (errors.length) return errors

  const found = neonBranches(db)
  if (found.length === 0) {
    return [`${where}: neon names no branch; give it productionBranchId, previewBranchId or an entry under branches`]
  }

  const field = db.onePassword?.field
  if (typeof field !== 'string') return errors
  const byField = new Map<string, Array<{ env: string; branchId: string }>>()
  for (const entry of found) {
    const resolved = resolveOpField(field, entry.env)
    byField.set(resolved, [...(byField.get(resolved) ?? []), entry])
  }
  for (const [resolved, entries] of byField) {
    if (new Set(entries.map((e) => e.branchId)).size > 1) {
      errors.push(
        `${where}: environments ${list(entries.map((e) => `${e.env} (${e.branchId})`))} would write the connection strings of different branches `
        + `to the one 1Password field "${resolved}"; environments that share a field must share a branch`,
      )
    }
  }
  return errors
}

/** One `databases` entry: its name, its Neon project, role and branches, and where the connection string is kept. */
function validateDatabase(entry: Record<string, unknown>, where: string): string[] {
  const errors: string[] = []
  if (typeof entry.name !== 'string' || entry.name === '') errors.push(`${where}: name must be a non-empty string`)
  // `where` shows the name already, quoted as JSON.
  else if (printedText(entry.name)) errors.push(`${where}: name ${printedText(entry.name)}`)

  if (!isMapping(entry.neon)) {
    errors.push(`${where}: neon must be a mapping`)
  } else {
    checkText(errors, where, 'neon.projectId', entry.neon.projectId, { required: true, rule: neonId })
    checkText(errors, where, 'neon.roleName', entry.neon.roleName, { required: true, rule: pathSegmentName })
    errors.push(...validateDatabaseBranches(entry as unknown as DatabaseRotationConfig, where))
  }

  checkOnePassword(errors, where, entry.onePassword)
  return errors
}

/**
 * The `github` targets of a secret. Owner, repository and secret name each
 * become one URL path segment. A GitHub environment is named with
 * `githubEnvironment`: a plain `environment` key would be ignored and the
 * value written as a repository secret, readable from any branch, so it is
 * refused.
 */
function validateGitHubTargets(github: unknown, secret: string): string[] {
  if (!Array.isArray(github)) return [`${secret}: github must be a list of mappings`]
  const errors: string[] = []
  github.forEach((target: unknown, index) => {
    const key = `github[${index}]`
    if (!isMapping(target)) {
      errors.push(`${secret}: ${key} must be a mapping`)
      return
    }
    checkText(errors, secret, `${key}.owner`, target.owner, { required: true, rule: repoName })
    checkText(errors, secret, `${key}.repo`, target.repo, { required: true, rule: repoName })
    checkText(errors, secret, `${key}.secretName`, target.secretName, { required: true, rule: secretName })

    const where = `${secret}: github target ${shown(target.owner)}/${shown(target.repo)} ${shown(target.secretName)}`
    if ('environment' in target) {
      errors.push(`${where} has \`environment\`; a GitHub environment is named with \`githubEnvironment\` (the secret's own \`environments\` list is something else)`)
    }
    const environment = target.githubEnvironment
    if (environment === undefined) return
    if (typeof environment !== 'string' || environment.trim() === '') {
      errors.push(`${where} has an empty githubEnvironment`)
    } else {
      checkText(errors, secret, `${key}.githubEnvironment`, environment, { rule: pathSegmentName })
    }
  })
  return errors
}

/** The `claudeCode` mappings of a secret: each names an MCP server and where in it the value goes. */
function validateClaudeCode(claudeCode: unknown, secret: string): string[] {
  if (!Array.isArray(claudeCode)) return [`${secret}: claudeCode must be a list of mappings`]
  const errors: string[] = []
  claudeCode.forEach((mapping: unknown, index) => {
    const key = `claudeCode[${index}]`
    if (!isMapping(mapping)) {
      errors.push(`${secret}: ${key} must be a mapping`)
      return
    }
    checkText(errors, secret, `${key}.mcpServer`, mapping.mcpServer, { required: true, rule: jsonKey })
    if (mapping.envVar === undefined && mapping.header === undefined) {
      errors.push(`${secret}: ${key} needs envVar or header`)
    }
    checkText(errors, secret, `${key}.envVar`, mapping.envVar, { rule: jsonKey })
    checkText(errors, secret, `${key}.header`, mapping.header, { rule: jsonKey })
    if (mapping.headerPrefix !== undefined && typeof mapping.headerPrefix !== 'string') {
      errors.push(`${secret}: ${key}.headerPrefix must be text`)
    }
  })
  return errors
}

/**
 * The whole `opServiceAccount` block of a secret.
 *
 * - The account that `rotate` creates is always described: `accountName`,
 *   `vault`, `permissions` and `expiresIn`. A block without one of them would
 *   pass `sync` and `verify` and fail in `rotate`.
 * - Where the token goes is optional: `settingsLocalPath` for a settings
 *   file, and `githubRepo` with `githubSecretName` for a GitHub secret. A key
 *   that is there must have a value, and half the pair is refused: it names
 *   no secret.
 * - `githubEnvironment` puts that GitHub secret in an environment, so it
 *   needs the pair. A plain `environment` key would be ignored and the token
 *   written as a repository secret, readable from any branch, so it is
 *   refused, as on a `github` target.
 */
function validateOpServiceAccount(account: unknown, secret: string): string[] {
  if (!isMapping(account)) return [`${secret}: opServiceAccount must be a mapping`]
  const errors: string[] = []
  checkText(errors, secret, 'opServiceAccount.accountName', account.accountName, { required: true, rule: opArgument })
  checkText(errors, secret, 'opServiceAccount.vault', account.vault, { required: true })
  checkText(errors, secret, 'opServiceAccount.permissions', account.permissions, { required: true })
  checkText(errors, secret, 'opServiceAccount.expiresIn', account.expiresIn, { required: true })
  checkText(errors, secret, 'opServiceAccount.settingsLocalPath', account.settingsLocalPath, { rule: repositoryFile })
  checkText(errors, secret, 'opServiceAccount.githubRepo', account.githubRepo, { rule: ownerAndRepo })
  checkText(errors, secret, 'opServiceAccount.githubSecretName', account.githubSecretName, { rule: secretName })

  const hasRepo = account.githubRepo !== undefined
  const hasSecretName = account.githubSecretName !== undefined
  if (hasRepo !== hasSecretName) {
    const [given, missing] = hasRepo ? ['githubRepo', 'githubSecretName'] : ['githubSecretName', 'githubRepo']
    errors.push(`${secret}: opServiceAccount has ${given} but no ${missing}; give both, or neither for no GitHub secret of its own`)
  }

  if ('environment' in account) {
    errors.push(`${secret}: opServiceAccount has \`environment\`; a GitHub environment is named with \`githubEnvironment\` (the secret's own \`environments\` list is something else)`)
  }
  const environment = account.githubEnvironment
  if (environment === undefined) return errors
  if (typeof environment !== 'string' || environment.trim() === '') {
    errors.push(`${secret}: opServiceAccount has an empty githubEnvironment`)
  } else {
    checkText(errors, secret, 'opServiceAccount.githubEnvironment', environment, { rule: pathSegmentName })
    if (!hasRepo && !hasSecretName) {
      errors.push(`${secret}: opServiceAccount.githubEnvironment needs githubRepo and githubSecretName, the secret it puts in that environment`)
    }
  }
  return errors
}

/**
 * `secretStorage` of a secret: how the provider's database keeps an OIDC
 * client secret, so it belongs to an `idp-client` secret only and is
 * `plaintext` or `sha256`. The digest has no salt, which is sound for a long
 * random value and for nothing shorter: `checkByteLength` refuses a
 * `byteLength` under 16 on any secret.
 */
function validateSecretStorage(entry: Record<string, unknown>, where: string): string[] {
  const storage = entry.secretStorage
  if (entry.type !== 'idp-client') return [`${where}: secretStorage is only for a secret of type idp-client`]
  if (typeof storage !== 'string' || !SECRET_STORAGES.includes(storage)) {
    return [`${where}: secretStorage ${JSON.stringify(storage)} must be ${SECRET_STORAGES.join(' or ')}`]
  }
  return []
}

/** One `secrets` entry: its name, type and environments, and every destination it names. */
function validateSecret(entry: Record<string, unknown>, where: string): string[] {
  const errors: string[] = []
  if (typeof entry.name !== 'string' || entry.name === '') errors.push(`${where}: name must be a non-empty string`)
  // `where` shows the name already, quoted as JSON.
  else if (printedText(entry.name)) errors.push(`${where}: name ${printedText(entry.name)}`)

  if (typeof entry.type !== 'string' || !SECRET_TYPES.includes(entry.type)) {
    const given = entry.type === undefined ? '' : ` ${JSON.stringify(entry.type)}`
    errors.push(`${where}: type${given} must be one of ${list(SECRET_TYPES)}`)
  }
  const environments = entry.environments
  if (!Array.isArray(environments) || environments.some((e) => typeof e !== 'string' || e === '')) {
    errors.push(`${where}: environments must be a list of environment names`)
  }
  checkByteLength(errors, where, entry.byteLength)

  if (entry.onePassword !== undefined) checkOnePassword(errors, where, entry.onePassword)
  if (entry.github !== undefined) errors.push(...validateGitHubTargets(entry.github, where))
  if (entry.claudeCode !== undefined) errors.push(...validateClaudeCode(entry.claudeCode, where))
  if (entry.opServiceAccount !== undefined) errors.push(...validateOpServiceAccount(entry.opServiceAccount, where))
  if (entry.secretStorage !== undefined) errors.push(...validateSecretStorage(entry, where))
  return errors
}

/** The mappings of a `databases` or `secrets` list, each with the name messages give it. */
function entries(
  errors: string[],
  kind: 'secret' | 'database',
  value: unknown,
): Array<{ entry: Record<string, unknown>; where: string }> {
  if (!Array.isArray(value)) {
    errors.push(`${kind}s must be a list`)
    return []
  }
  const found: Array<{ entry: Record<string, unknown>; where: string }> = []
  value.forEach((entry: unknown, index) => {
    if (isMapping(entry)) found.push({ entry, where: entryLabel(kind, entry, index) })
    else errors.push(`${kind}s[${index}] must be a mapping`)
  })
  return found
}

/**
 * Validates a rotation config before a command acts on it. Returns an array
 * of error strings (empty = valid); each names the entry and the key.
 *
 * - `toolEnv`: only the credentials the tool itself reads can be named,
 *   NEON_API_KEY and GITHUB_TOKEN. Any other name would let a config change
 *   set a variable that the tool or a program it starts reads for another
 *   purpose. Each value must be an op:// reference with at least
 *   vault/item/field. A literal value would let a config change supply its
 *   own credentials, such as a GitHub token for someone else's account.
 * - Shape: `databases` and `secrets` are lists of mappings with the keys the
 *   commands read, so a missing key is reported here and not as a TypeError
 *   half-way through a rotation.
 * - Identifiers: whatever becomes part of a GitHub or Neon API path, starts
 *   an `op` argument or names a file to write must look like what it is.
 * - Neon branches can be told apart: see `validateDatabaseBranches`, and the
 *   idp-client rule below.
 * - `secretStorage` is a mode the tool knows, on an `idp-client` secret.
 */
export function validateRotationConfig(config: RotationConfig): string[] {
  const errors: string[] = []

  // Validate toolEnv entries
  const toolEnv: unknown = config.toolEnv
  if (toolEnv !== undefined && toolEnv !== null && !isMapping(toolEnv)) {
    errors.push('toolEnv must be a mapping from variable name to op:// reference')
  } else if (isMapping(toolEnv)) {
    for (const [key, value] of Object.entries(toolEnv)) {
      // A name that is refused is reported once: its value does not matter.
      const nameProblem = toolEnvNameProblem(key)
      if (nameProblem) {
        errors.push(nameProblem)
        continue
      }
      const valueProblem = opReferenceProblem(value)
      if (valueProblem) errors.push(`toolEnv "${key}" ${valueProblem}`)
    }
  }

  // The key of the GitHub fingerprints: a reference like a toolEnv value. A
  // key that is there needs one, so `fingerprintKey:` with nothing after it
  // is refused and does not quietly mean fingerprints without a key.
  if (config.fingerprintKey !== undefined) {
    const problem = opReferenceProblem(config.fingerprintKey)
    if (problem) errors.push(`fingerprintKey ${problem}`)
  }

  const secrets = entries(errors, 'secret', config.secrets ?? [])
  for (const { entry, where } of secrets) {
    errors.push(...validateSecret(entry, where))
  }

  const databases = entries(errors, 'database', config.databases ?? [])
  for (const { entry, where } of databases) {
    errors.push(...validateDatabase(entry, where))
  }

  // An idp-client secret is written to its idpDatabase after it is rotated.
  // Without the id of its client, a database of that name and a branch for
  // the environment, that write cannot happen, and the new secret would be
  // left in 1Password only.
  for (const { entry, where } of secrets) {
    if (entry.type !== 'idp-client') continue
    checkText(errors, where, 'oidcClientId', entry.oidcClientId, { required: true, rule: printedText })
    checkText(errors, where, 'idpDatabase', entry.idpDatabase, { required: true })
    if (typeof entry.idpDatabase !== 'string' || entry.idpDatabase === '') continue
    const db = databases.find((d) => d.entry.name === entry.idpDatabase)?.entry
    if (!db) {
      const names = databases.map((d) => d.entry.name).filter((name) => typeof name === 'string' && name !== '')
      // Quoted as JSON, like the name that was asked for: these names may be ones validation refuses.
      const defined = names.length ? `databases: ${names.map((name) => JSON.stringify(name)).join(', ')}` : 'it defines no database'
      errors.push(`${where}: idpDatabase ${JSON.stringify(entry.idpDatabase)} is not a database in rotation.yaml (${defined})`)
      continue
    }
    // A database without a `neon` mapping is reported as that.
    if (!isMapping(db.neon) || !Array.isArray(entry.environments)) continue
    for (const env of entry.environments) {
      if (typeof env !== 'string' || neonBranchId(db as unknown as DatabaseRotationConfig, env) !== undefined) continue
      errors.push(
        `${where}: lists the environment "${env}", but its idpDatabase "${db.name}" has no Neon branch for it; `
        + `add neon.branches.${env} to that database, or drop the environment`,
      )
    }
  }

  return errors
}
