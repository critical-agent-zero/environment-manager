import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { Manifest, RotationConfig, ManifestValue } from './types.js'

const CONFIG_DIR = '.environment-manager'

function configPath(repoRoot: string, filename: string): string {
  return resolve(repoRoot, CONFIG_DIR, filename)
}

/** `read` says how the file is wanted: as text, or as the bytes it has. */
function readConfig<T>(repoRoot: string, filename: string, hint: string, read: (path: string) => T): T {
  try {
    return read(configPath(repoRoot, filename))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`No ${CONFIG_DIR}/${filename} in ${resolve(repoRoot)}. ${hint}`)
    }
    throw err
  }
}

function resolveManifestValues(raw: Record<string, ManifestValue>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(raw).map(([key, val]) => [
      key,
      typeof val === 'string' ? val : val.value,
    ]),
  )
}

export function loadManifest(repoRoot: string, env: string): Manifest {
  const raw = readConfig(repoRoot, `${env}.manifest.yaml`, 'Run from the repository root, and check the manifest name.', (path) => readFileSync(path, 'utf-8'))
  const parsed = parseYaml(raw) ?? {}
  const rawShared = (parsed.shared ?? {}) as Record<string, ManifestValue>
  const rawProjects = (parsed.projects ?? {}) as Record<string, Record<string, ManifestValue>>
  return {
    shared: resolveManifestValues(rawShared),
    projects: Object.fromEntries(
      Object.entries(rawProjects).map(([name, vars]) => [
        name,
        resolveManifestValues(vars),
      ]),
    ),
    ignore: (parsed.ignore as string[] | undefined) ?? [],
  }
}

export function loadRotationConfig(repoRoot: string): RotationConfig {
  return parseRotationConfig(readRotationConfig(repoRoot).toString('utf-8'))
}

/**
 * The bytes of the repository's rotation.yaml, in one read. A command parses
 * and checks these; `schedule install` then copies and approves the same
 * bytes, and not a later state of the file.
 */
export function readRotationConfig(repoRoot: string): Buffer {
  return readConfig(
    repoRoot, 'rotation.yaml', 'Run from the repository root; sync, verify, rotate, clear-previous, record and schedule need it.',
    (path) => readFileSync(path),
  )
}

/**
 * The config in the text of a rotation.yaml. `loadRotationConfig` reads the
 * file and hands it here; the scheduled job hands over the text it has just
 * compared with its approval, so that what it parses is what it compared.
 */
export function parseRotationConfig(raw: string): RotationConfig {
  const parsed = parseYaml(raw) ?? {}
  // A list or a bare value has none of the keys below: it would load as an
  // empty config, and every command would find nothing to do.
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${CONFIG_DIR}/rotation.yaml must be a mapping with the keys vault, toolEnv, fingerprintKey, databases and secrets`)
  }
  // The op helpers read the vault from OP_VAULT at call time; an explicit
  // OP_VAULT in the environment wins over the config file.
  if (parsed.vault && !process.env.OP_VAULT) {
    process.env.OP_VAULT = parsed.vault
  }
  return {
    vault: parsed.vault,
    toolEnv: parsed.toolEnv,
    fingerprintKey: parsed.fingerprintKey,
    databases: parsed.databases ?? [],
    secrets: parsed.secrets ?? [],
  }
}
