import { neonBranchId, neonBranches } from './environments.js'
import { resolveOpField } from './op-field.js'
import type { DatabaseRotationConfig, RotationConfig } from './types.js'

function list(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/**
 * A database's Neon branches. `neon.branches` must map environment names to
 * branch ids and agree with productionBranchId and previewBranchId. Two
 * environments that are stored in the same 1Password field must use the same
 * branch, or rotating one would overwrite the other's connection string.
 */
function validateDatabaseBranches(db: DatabaseRotationConfig): string[] {
  const errors: string[] = []
  const where = `database "${db.name}"`
  const neon: Partial<DatabaseRotationConfig['neon']> = db.neon ?? {}

  const branches: unknown = neon.branches
  if (branches !== undefined) {
    if (typeof branches !== 'object' || branches === null || Array.isArray(branches)) {
      return [`${where}: neon.branches must be a mapping from environment name to branch id`]
    }
    for (const [env, id] of Object.entries(branches)) {
      if (typeof id !== 'string' || id === '') {
        errors.push(`${where}: neon.branches.${env} must be a branch id`)
      }
    }
    for (const [env, key] of [['production', 'productionBranchId'], ['preview', 'previewBranchId']] as const) {
      const mapped = Object.hasOwn(branches, env) ? (branches as Record<string, unknown>)[env] : undefined
      const named = neon[key]
      if (typeof mapped === 'string' && mapped && typeof named === 'string' && named && mapped !== named) {
        errors.push(`${where}: neon.branches.${env} (${mapped}) and neon.${key} (${named}) name different branches; keep one`)
      }
    }
  }
  if (errors.length) return errors

  const field = db.onePassword?.field
  if (typeof field !== 'string') return errors
  const byField = new Map<string, Array<{ env: string; branchId: string }>>()
  for (const entry of neonBranches(db)) {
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

/**
 * Validates a rotation config's toolEnv entries: each must be an op:// reference
 * with at least vault/item/field. A literal value would let a config change
 * supply its own credentials, such as a GitHub token for someone else's account.
 * Also checks that GitHub targets name a GitHub environment correctly, and
 * that every database's Neon branches can be told apart: see
 * `validateDatabaseBranches`, and the idp-client rule below.
 *
 * Returns an array of error strings (empty = valid).
 */
export function validateRotationConfig(config: RotationConfig): string[] {
  const errors: string[] = []

  // Validate toolEnv entries
  if (config.toolEnv) {
    for (const [key, value] of Object.entries(config.toolEnv)) {
      if (!value) {
        errors.push(`toolEnv "${key}" has an empty value`)
        continue
      }
      if (!value.startsWith('op://')) {
        errors.push(`toolEnv "${key}" must be an op:// reference, not a literal value`)
        continue
      }
      {
        const segments = value.replace('op://', '').split('/')
        if (segments.length < 3) {
          errors.push(`toolEnv "${key}" op:// URI should have at least 3 path segments (vault/item/field), got ${segments.length}`)
        }
      }
    }
  }

  // GitHub targets: a GitHub environment is named with `githubEnvironment`.
  // A plain `environment` key would be ignored and the value written as a
  // repository secret, readable from any branch, so it is refused.
  for (const secret of config.secrets ?? []) {
    for (const target of secret.github ?? []) {
      const where = `secret "${secret.name}": github target ${target.owner}/${target.repo} ${target.secretName}`
      if ('environment' in target) {
        errors.push(`${where} has \`environment\`; a GitHub environment is named with \`githubEnvironment\` (the secret's own \`environments\` list is something else)`)
      }
      if (target.githubEnvironment !== undefined && (typeof target.githubEnvironment !== 'string' || target.githubEnvironment.trim() === '')) {
        errors.push(`${where} has an empty githubEnvironment`)
      }
    }
  }

  for (const db of config.databases ?? []) {
    errors.push(...validateDatabaseBranches(db))
  }

  // An idp-client secret is written to its idpDatabase after it is rotated.
  // Without a branch for the environment that write cannot happen, and the
  // new secret would be left in 1Password only.
  for (const secret of config.secrets ?? []) {
    if (secret.type !== 'idp-client' || !secret.idpDatabase || !Array.isArray(secret.environments)) continue
    const db = (config.databases ?? []).find((d) => d.name === secret.idpDatabase)
    if (!db) continue
    for (const env of secret.environments) {
      if (neonBranchId(db, env) === undefined) {
        errors.push(
          `secret "${secret.name}": lists the environment "${env}", but its idpDatabase "${db.name}" has no Neon branch for it; `
          + `add neon.branches.${env} to that database, or drop the environment`,
        )
      }
    }
  }

  return errors
}
