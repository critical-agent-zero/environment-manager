import { describe, it, expect } from 'vitest'
import { selectRotationTargets } from './rotation-selection.js'
import type { DatabaseRotationConfig, RotationConfig, SecretRotationConfig } from './types.js'

function db(name: string): DatabaseRotationConfig {
  return {
    name,
    neon: { projectId: `proj-${name}`, productionBranchId: 'br-prod', previewBranchId: 'br-preview', roleName: 'app_user' },
    onePassword: { itemId: `${name}-item`, field: 'connection_string' },
  }
}

function secret(name: string): SecretRotationConfig {
  return { name, type: 'random', onePassword: { itemId: `${name}-item`, field: 'value' }, environments: ['production'] }
}

const config: RotationConfig = {
  databases: [db('main'), db('analytics')],
  secrets: [secret('session-secret'), secret('api-key')],
}

function names(selection: { databases: { name: string }[]; secrets: { name: string }[] }): { databases: string[]; secrets: string[] } {
  return { databases: selection.databases.map((d) => d.name), secrets: selection.secrets.map((s) => s.name) }
}

describe('selectRotationTargets', () => {
  describe('without a name flag, --mode decides', () => {
    it('all selects every database and every secret', () => {
      expect(names(selectRotationTargets(config, { mode: 'all' })))
        .toEqual({ databases: ['main', 'analytics'], secrets: ['session-secret', 'api-key'] })
    })

    it('defaults to all', () => {
      expect(names(selectRotationTargets(config, {})))
        .toEqual({ databases: ['main', 'analytics'], secrets: ['session-secret', 'api-key'] })
    })

    it('db selects every database and no secret', () => {
      expect(names(selectRotationTargets(config, { mode: 'db' })))
        .toEqual({ databases: ['main', 'analytics'], secrets: [] })
    })

    it('secrets selects every secret and no database', () => {
      expect(names(selectRotationTargets(config, { mode: 'secrets' })))
        .toEqual({ databases: [], secrets: ['session-secret', 'api-key'] })
    })
  })

  describe('a name flag selects only what it names', () => {
    it('--secret alone selects that secret and no database', () => {
      expect(names(selectRotationTargets(config, { mode: 'all', secret: 'session-secret' })))
        .toEqual({ databases: [], secrets: ['session-secret'] })
    })

    it('--service alone selects that database and no secret', () => {
      expect(names(selectRotationTargets(config, { mode: 'all', service: 'analytics' })))
        .toEqual({ databases: ['analytics'], secrets: [] })
    })

    it('both flags select exactly those two', () => {
      expect(names(selectRotationTargets(config, { mode: 'all', service: 'main', secret: 'api-key' })))
        .toEqual({ databases: ['main'], secrets: ['api-key'] })
    })

    it('a --mode of the same kind changes nothing', () => {
      expect(names(selectRotationTargets(config, { mode: 'secrets', secret: 'api-key' })))
        .toEqual({ databases: [], secrets: ['api-key'] })
      expect(names(selectRotationTargets(config, { mode: 'db', service: 'main' })))
        .toEqual({ databases: ['main'], secrets: [] })
    })
  })

  describe('a name that rotation.yaml does not define is refused', () => {
    it('names the unknown secret and lists the ones there are', () => {
      expect(() => selectRotationTargets(config, { mode: 'all', secret: 'no-such-name' }))
        .toThrow('--secret "no-such-name" is not a secret in rotation.yaml (secrets: session-secret, api-key)')
    })

    it('names the unknown database and lists the ones there are', () => {
      expect(() => selectRotationTargets(config, { mode: 'all', service: 'no-such-name' }))
        .toThrow('--service "no-such-name" is not a database in rotation.yaml (databases: main, analytics)')
    })

    it('refuses an unknown name even when the other flag is valid', () => {
      expect(() => selectRotationTargets(config, { mode: 'all', service: 'main', secret: 'typo' }))
        .toThrow('--secret "typo" is not a secret')
    })

    it('points at the other flag when the name is of the other kind', () => {
      expect(() => selectRotationTargets(config, { mode: 'all', secret: 'main' }))
        .toThrow('"main" is a database: use --service')
      expect(() => selectRotationTargets(config, { mode: 'all', service: 'api-key' }))
        .toThrow('"api-key" is a secret: use --secret')
    })

    it('refuses an empty name instead of selecting everything', () => {
      expect(() => selectRotationTargets(config, { mode: 'all', secret: '' })).toThrow('--secret "" is not a secret')
      expect(() => selectRotationTargets(config, { mode: 'all', service: '' })).toThrow('--service "" is not a database')
    })

    it('says so when rotation.yaml has none of that kind', () => {
      expect(() => selectRotationTargets({ databases: [], secrets: config.secrets }, { service: 'main' }))
        .toThrow('--service "main" is not a database in rotation.yaml (it defines no databases)')
    })
  })

  describe('--mode', () => {
    it('refuses a value other than db, secrets or all', () => {
      expect(() => selectRotationTargets(config, { mode: 'database' }))
        .toThrow('--mode must be db, secrets or all, not "database"')
      expect(() => selectRotationTargets(config, { mode: '' })).toThrow('--mode must be db, secrets or all')
    })

    it('refuses a name flag of the kind it excludes', () => {
      expect(() => selectRotationTargets(config, { mode: 'db', secret: 'session-secret' }))
        .toThrow('--mode db selects no secret, so it cannot be combined with --secret')
      expect(() => selectRotationTargets(config, { mode: 'secrets', service: 'main' }))
        .toThrow('--mode secrets selects no database, so it cannot be combined with --service')
    })

    it('refuses the contradiction even when the other name flag fits', () => {
      expect(() => selectRotationTargets(config, { mode: 'db', service: 'main', secret: 'session-secret' }))
        .toThrow('cannot be combined with --secret')
    })
  })
})
