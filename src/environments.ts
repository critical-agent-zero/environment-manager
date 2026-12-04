import type { DatabaseRotationConfig, RotationConfig, SecretRotationConfig } from './types.js'

/** The two environments every rotation.yaml has, whatever it lists. */
const BUILT_IN = ['production', 'preview']

/** A YAML mapping: an object that is not a list. */
export function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function branchId(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * The Neon branch of a database in one environment, or undefined when the
 * database has none there.
 *
 * `neon.branches` maps an environment name to a branch id.
 * `neon.productionBranchId` and `neon.previewBranchId` mean
 * `branches.production` and `branches.preview`. No other name ever resolves
 * to the production branch: a caller that gets undefined must leave the
 * database alone.
 */
export function neonBranchId(db: DatabaseRotationConfig, env: string): string | undefined {
  const neon: Partial<DatabaseRotationConfig['neon']> = db.neon ?? {}
  if (isMapping(neon.branches) && Object.hasOwn(neon.branches, env)) {
    const mapped = branchId(neon.branches[env])
    if (mapped) return mapped
  }
  if (env === 'production') return branchId(neon.productionBranchId)
  if (env === 'preview') return branchId(neon.previewBranchId)
  return undefined
}

/** Every environment a database has a branch for, with that branch, in the order rotation.yaml gives them. */
export function neonBranches(db: DatabaseRotationConfig): Array<{ env: string; branchId: string }> {
  const neon: Partial<DatabaseRotationConfig['neon']> = db.neon ?? {}
  const names = [...BUILT_IN, ...(isMapping(neon.branches) ? Object.keys(neon.branches) : [])]
  const found: Array<{ env: string; branchId: string }> = []
  for (const env of new Set(names)) {
    const id = neonBranchId(db, env)
    if (id) found.push({ env, branchId: id })
  }
  return found
}

/**
 * The environment names a command accepts: production and preview, every
 * name in a secret's `environments` list, and every key of a database's
 * `neon.branches`.
 */
export function knownEnvironments(config: RotationConfig): string[] {
  const names = [...BUILT_IN]
  for (const secret of config.secrets ?? []) {
    if (Array.isArray(secret?.environments)) names.push(...secret.environments.filter((e) => typeof e === 'string'))
  }
  for (const db of config.databases ?? []) {
    if (isMapping(db?.neon?.branches)) names.push(...Object.keys(db.neon.branches))
  }
  return [...new Set(names)]
}

/**
 * Throws for an environment name rotation.yaml does not use, such as a
 * mistyped `prod`. It reads only the config, so a command can refuse the name
 * before it loads any credential.
 */
export function assertKnownEnvironment(config: RotationConfig, env: string): void {
  const known = knownEnvironments(config)
  if (known.includes(env)) return
  throw new Error(
    `"${env}" is not an environment in rotation.yaml (environments: ${known.join(', ')}). `
    + 'To add one, list it in a secret\'s `environments` or give a database a branch for it under `neon.branches`.',
  )
}

/**
 * What belongs to an environment: the databases that have a branch for it
 * and the secrets that list it.
 */
export function inEnvironment(
  config: RotationConfig,
  env: string,
): { databases: DatabaseRotationConfig[]; secrets: SecretRotationConfig[] } {
  return {
    databases: config.databases.filter((db) => neonBranchId(db, env) !== undefined),
    secrets: config.secrets.filter((secret) => secret.environments.includes(env)),
  }
}
