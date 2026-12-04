import { describe, it, expect } from 'vitest'
import { assertKnownEnvironment, inEnvironment, knownEnvironments, neonBranchId, neonBranches } from './environments.js'
import type { DatabaseRotationConfig, RotationConfig, SecretRotationConfig } from './types.js'

function db(neon: Partial<DatabaseRotationConfig['neon']>, name = 'main'): DatabaseRotationConfig {
  return {
    name,
    neon: { projectId: 'proj-main', roleName: 'app_user', ...neon },
    onePassword: { itemId: 'main-item', field: 'connection_string' },
  }
}

function secret(name: string, environments: string[]): SecretRotationConfig {
  return { name, type: 'random', onePassword: { itemId: `${name}-item`, field: 'value' }, environments }
}

describe('neonBranchId', () => {
  const legacy = db({ productionBranchId: 'br-prod', previewBranchId: 'br-preview' })

  it('production and preview keep meaning productionBranchId and previewBranchId', () => {
    expect(neonBranchId(legacy, 'production')).toBe('br-prod')
    expect(neonBranchId(legacy, 'preview')).toBe('br-preview')
  })

  it('never falls back to production for another name', () => {
    expect(neonBranchId(legacy, 'prod')).toBeUndefined()
    expect(neonBranchId(legacy, 'staging')).toBeUndefined()
    expect(neonBranchId(legacy, 'Production')).toBeUndefined()
    expect(neonBranchId(legacy, '')).toBeUndefined()
  })

  it('reads any environment from neon.branches', () => {
    const mapped = db({ branches: { live: 'br-live', preview: 'br-preview', staging: 'br-live' } })
    expect(neonBranchId(mapped, 'live')).toBe('br-live')
    expect(neonBranchId(mapped, 'staging')).toBe('br-live')
    expect(neonBranchId(mapped, 'preview')).toBe('br-preview')
    expect(neonBranchId(mapped, 'production')).toBeUndefined()
  })

  it('combines both forms', () => {
    const both = db({ productionBranchId: 'br-prod', branches: { staging: 'br-prod' } })
    expect(neonBranchId(both, 'production')).toBe('br-prod')
    expect(neonBranchId(both, 'staging')).toBe('br-prod')
    expect(neonBranchId(both, 'preview')).toBeUndefined()
  })

  it('has no branch for an environment whose id is missing or empty', () => {
    expect(neonBranchId(db({ productionBranchId: 'br-prod' }), 'preview')).toBeUndefined()
    expect(neonBranchId(db({ productionBranchId: '', previewBranchId: 'br-preview' }), 'production')).toBeUndefined()
    expect(neonBranchId(db({ branches: { staging: '' } }), 'staging')).toBeUndefined()
  })

  it('does not take an inherited object property for a branch', () => {
    const mapped = db({ branches: { staging: 'br-staging' } })
    expect(neonBranchId(mapped, 'constructor')).toBeUndefined()
    expect(neonBranchId(mapped, 'toString')).toBeUndefined()
    expect(neonBranchId(mapped, '__proto__')).toBeUndefined()
  })
})

describe('knownEnvironments', () => {
  it('always knows production and preview', () => {
    expect(knownEnvironments({ databases: [], secrets: [] })).toEqual(['production', 'preview'])
  })

  it('adds every name in a secret\'s environments and every neon.branches key, once each', () => {
    const config: RotationConfig = {
      databases: [
        db({ productionBranchId: 'br-prod', branches: { staging: 'br-prod', qa: 'br-prod' } }),
        db({ branches: { live: 'br-live', preview: 'br-preview' } }, 'analytics'),
      ],
      secrets: [secret('session-secret', ['production', 'staging']), secret('api-key', ['demo'])],
    }
    expect(knownEnvironments(config)).toEqual(['production', 'preview', 'staging', 'demo', 'qa', 'live'])
  })

  it('reads a config whose entries are incomplete', () => {
    const config = {
      databases: [{ name: 'main' }],
      secrets: [{ name: 'session-secret', type: 'random' }],
    } as unknown as RotationConfig
    expect(knownEnvironments(config)).toEqual(['production', 'preview'])
  })
})

describe('assertKnownEnvironment', () => {
  const config: RotationConfig = {
    databases: [db({ productionBranchId: 'br-prod', previewBranchId: 'br-preview', branches: { qa: 'br-prod' } })],
    secrets: [secret('session-secret', ['production', 'staging'])],
  }

  it('accepts production, preview, a secret\'s environment and a neon.branches key', () => {
    for (const env of ['production', 'preview', 'staging', 'qa']) {
      expect(() => assertKnownEnvironment(config, env)).not.toThrow()
    }
  })

  it('refuses any other name and lists the names there are', () => {
    expect(() => assertKnownEnvironment(config, 'prod')).toThrow(
      '"prod" is not an environment in rotation.yaml (environments: production, preview, staging, qa)',
    )
  })

  it('compares names exactly', () => {
    expect(() => assertKnownEnvironment(config, 'Production')).toThrow('"Production" is not an environment')
    expect(() => assertKnownEnvironment(config, 'production ')).toThrow('is not an environment')
  })
})

describe('inEnvironment', () => {
  const config: RotationConfig = {
    databases: [
      db({ productionBranchId: 'br-prod', previewBranchId: 'br-preview' }),
      db({ productionBranchId: 'br-a', branches: { staging: 'br-a' } }, 'analytics'),
    ],
    secrets: [secret('session-secret', ['production', 'staging']), secret('api-key', ['production'])],
  }
  const names = (env: string) => {
    const found = inEnvironment(config, env)
    return { databases: found.databases.map((d) => d.name), secrets: found.secrets.map((s) => s.name) }
  }

  it('keeps the databases that have a branch for the environment and the secrets that list it', () => {
    expect(names('production')).toEqual({ databases: ['main', 'analytics'], secrets: ['session-secret', 'api-key'] })
    expect(names('preview')).toEqual({ databases: ['main'], secrets: [] })
    expect(names('staging')).toEqual({ databases: ['analytics'], secrets: ['session-secret'] })
  })

  it('keeps nothing for a name rotation.yaml does not use', () => {
    expect(names('prod')).toEqual({ databases: [], secrets: [] })
  })
})

describe('neonBranches', () => {
  it('lists production and preview first, then the neon.branches keys, each once', () => {
    expect(neonBranches(db({ productionBranchId: 'br-prod', previewBranchId: 'br-preview', branches: { staging: 'br-prod', production: 'br-prod' } })))
      .toEqual([
        { env: 'production', branchId: 'br-prod' },
        { env: 'preview', branchId: 'br-preview' },
        { env: 'staging', branchId: 'br-prod' },
      ])
  })

  it('leaves out an environment without a branch', () => {
    expect(neonBranches(db({ branches: { live: 'br-live' } }))).toEqual([{ env: 'live', branchId: 'br-live' }])
    expect(neonBranches(db({}))).toEqual([])
  })
})
