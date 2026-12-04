import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { validateRotationConfig } from './config-validation.js'
import type { RotationConfig } from './types.js'

// Every ```yaml block of the README must be something the tool accepts: a
// reader who copies an example gets a file that loads.

const README = readFileSync(resolve(import.meta.dirname, '../README.md'), 'utf-8')

type Mapping = Record<string, unknown>

interface Example {
  /** The README line the block starts on, for the test name. */
  line: number
  parsed: unknown
}

const isMapping = (value: unknown): value is Mapping => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The ```yaml blocks, with the indentation of a block inside a list item removed. */
function yamlExamples(): Example[] {
  const examples: Example[] = []
  const lines = README.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(/^(\s*)```ya?ml\s*$/)
    if (!open) continue
    const body: string[] = []
    let j = i + 1
    while (j < lines.length && lines[j].trim() !== '```') body.push(lines[j++])
    const indent = Math.min(...body.filter((l) => l.trim() !== '').map((l) => l.length - l.trimStart().length))
    examples.push({ line: i + 1, parsed: parseYaml(body.map((l) => l.slice(indent)).join('\n')) })
    i = j
  }
  return examples
}

const MANIFEST_KEYS = ['shared', 'projects', 'ignore']
const ROTATION_KEYS = ['vault', 'toolEnv', 'fingerprintKey', 'databases', 'secrets']
const SECRET_KEYS = ['onePassword', 'github', 'claudeCode', 'opServiceAccount']

/** What rotation.yaml would hold if it were this example alone. */
function asRotationConfig(parsed: unknown): RotationConfig | undefined {
  // A whole file, or some of its top-level keys.
  if (isMapping(parsed) && Object.keys(parsed).every((k) => ROTATION_KEYS.includes(k))) {
    return { databases: [], secrets: [], ...parsed } as RotationConfig
  }
  // The `neon` key of a database, shown on its own.
  if (isMapping(parsed) && Object.keys(parsed).join() === 'neon') {
    const database = { name: 'main', ...parsed, onePassword: { itemId: 'Database', field: 'connection_string' } }
    return { databases: [database], secrets: [] } as unknown as RotationConfig
  }
  // Some keys of one secret, shown on their own.
  if (isMapping(parsed) && Object.keys(parsed).length > 0 && Object.keys(parsed).every((k) => SECRET_KEYS.includes(k))) {
    const type = 'opServiceAccount' in parsed ? 'op-service-account' : 'external'
    return { databases: [], secrets: [{ name: 'example', type, environments: ['production'], ...parsed }] } as unknown as RotationConfig
  }
  // Entries of the `secrets` list, shown without the key.
  if (Array.isArray(parsed) && parsed.every((entry) => isMapping(entry) && 'type' in entry)) {
    return { databases: [], secrets: parsed } as RotationConfig
  }
  return undefined
}

/**
 * An example on its own. An idp-client entry must name a database, which
 * another example defines: here one of that name stands in for it, with a
 * branch for each environment the entry lists.
 */
function onItsOwn(config: RotationConfig): RotationConfig {
  const standIns = new Map<string, Record<string, string>>()
  for (const secret of config.secrets) {
    const name = secret.type === 'idp-client' ? secret.idpDatabase : undefined
    if (name === undefined || config.databases.some((d) => d.name === name)) continue
    const branches = standIns.get(name) ?? {}
    for (const env of secret.environments) branches[env] = 'br-example-id'
    standIns.set(name, branches)
  }
  const databases = [...standIns].map(([name, branches]) => ({
    name,
    neon: { projectId: 'your-project-id', roleName: 'app_user', branches },
    onePassword: { itemId: 'Database', field: 'connection_string' },
  }))
  return { ...config, databases: [...config.databases, ...databases] }
}

const isManifest = (parsed: unknown): boolean =>
  isMapping(parsed) && Object.keys(parsed).length > 0 && Object.keys(parsed).every((k) => MANIFEST_KEYS.includes(k))

describe('README examples', () => {
  const examples = yamlExamples()
  const rotation = examples.flatMap((example) => {
    const config = asRotationConfig(example.parsed)
    return config ? [{ line: example.line, config }] : []
  })

  it('are found', () => {
    expect(rotation.length).toBeGreaterThan(0)
    expect(examples.some((e) => isManifest(e.parsed))).toBe(true)
  })

  it.each(examples)('the YAML at line $line is a manifest or part of rotation.yaml', ({ parsed }) => {
    // An example of a new shape must be taught to this file, so that it is validated too.
    expect(isManifest(parsed) || asRotationConfig(parsed) !== undefined).toBe(true)
  })

  it.each(examples.filter((e) => isManifest(e.parsed)))('the manifest at line $line maps names to text', ({ parsed }) => {
    const manifest = parsed as { shared?: Mapping; projects?: Record<string, Mapping> }
    for (const block of [manifest.shared ?? {}, ...Object.values(manifest.projects ?? {})]) {
      for (const value of Object.values(block)) expect(typeof value).toBe('string')
    }
  })

  it.each(rotation)('the rotation.yaml example at line $line validates', ({ config }) => {
    expect(validateRotationConfig(onItsOwn(config))).toEqual([])
  })

  it('validate together, as one rotation.yaml', () => {
    const databases = rotation.flatMap((r) => r.config.databases)
    const secrets = rotation.flatMap((r) => r.config.secrets)
    const toolEnv = Object.assign({}, ...rotation.map((r) => r.config.toolEnv ?? {}))
    // The idp-client example names the `main` database: the rules between entries apply here.
    expect(secrets.some((s) => s.type === 'idp-client' && databases.some((d) => d.name === s.idpDatabase))).toBe(true)
    const fingerprintKey = rotation.map((r) => r.config.fingerprintKey).find((key) => key !== undefined)
    // The `fingerprintKey` example is among them, and is the reference it claims to be.
    expect(fingerprintKey).toMatch(/^op:\/\//)
    expect(validateRotationConfig({ toolEnv, fingerprintKey, databases, secrets })).toEqual([])
  })
})
