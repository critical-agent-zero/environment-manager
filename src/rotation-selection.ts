import type { DatabaseRotationConfig, RotationConfig, SecretRotationConfig } from './types.js'

export interface RotationSelectionOptions {
  /** `rotate --mode`: db, secrets or all (the default). */
  mode?: string
  /** `rotate --service`: the name of one database. */
  service?: string
  /** `rotate --secret`: the name of one secret. */
  secret?: string
}

export interface RotationSelection {
  databases: DatabaseRotationConfig[]
  secrets: SecretRotationConfig[]
}

const MODES = ['db', 'secrets', 'all']

function unknownName(
  flag: string,
  kind: string,
  name: string,
  known: { name: string }[],
  otherKind: string,
  otherFlag: string,
  others: { name: string }[],
): Error {
  const list = known.length ? `${kind}s: ${known.map((i) => i.name).join(', ')}` : `it defines no ${kind}s`
  const hint = others.some((i) => i.name === name) ? `; "${name}" is a ${otherKind}: use ${otherFlag}` : ''
  return new Error(`${flag} "${name}" is not a ${kind} in rotation.yaml (${list})${hint}`)
}

/**
 * What `rotate` acts on, before `--due` narrows it.
 *
 * A name flag selects only what it names: `--secret` alone selects no
 * database, `--service` alone no secret, both exactly those two. Without a
 * name flag, `--mode` selects every database, every secret, or both.
 *
 * Throws for a `--mode` value other than db, secrets or all, for a name flag
 * of the kind `--mode` excludes, and for a name rotation.yaml does not
 * define. It reads only the config, so a caller can refuse a mistyped
 * command before it loads any credential.
 */
export function selectRotationTargets(config: RotationConfig, opts: RotationSelectionOptions): RotationSelection {
  const mode = opts.mode ?? 'all'
  const { service, secret } = opts

  if (!MODES.includes(mode)) {
    throw new Error(`--mode must be db, secrets or all, not "${mode}"`)
  }
  if (mode === 'db' && secret !== undefined) {
    throw new Error('--mode db selects no secret, so it cannot be combined with --secret; drop one of the two')
  }
  if (mode === 'secrets' && service !== undefined) {
    throw new Error('--mode secrets selects no database, so it cannot be combined with --service; drop one of the two')
  }

  const namedDatabases = config.databases.filter((d) => d.name === service)
  if (service !== undefined && namedDatabases.length === 0) {
    throw unknownName('--service', 'database', service, config.databases, 'secret', '--secret', config.secrets)
  }
  const namedSecrets = config.secrets.filter((s) => s.name === secret)
  if (secret !== undefined && namedSecrets.length === 0) {
    throw unknownName('--secret', 'secret', secret, config.secrets, 'database', '--service', config.databases)
  }

  if (service !== undefined || secret !== undefined) {
    return { databases: namedDatabases, secrets: namedSecrets }
  }
  return {
    databases: mode === 'secrets' ? [] : config.databases,
    secrets: mode === 'db' ? [] : config.secrets,
  }
}
