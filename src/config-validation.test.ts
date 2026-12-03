import { describe, it, expect } from 'vitest'
import { validateRotationConfig } from './config-validation.js'
import type { RotationConfig } from './types.js'

describe('validateRotationConfig — toolEnv', () => {
  it('returns no errors when toolEnv values are valid', () => {
    const config: RotationConfig = {
      toolEnv: {
        NEON_API_KEY: 'op://Vault/item/field',
        GITHUB_TOKEN: 'op://Vault/item2/field2',
      },
      databases: [],
      secrets: [],
    }

    expect(validateRotationConfig(config)).toEqual([])
  })

  it('returns error when a toolEnv value is empty', () => {
    const config: RotationConfig = {
      toolEnv: { NEON_API_KEY: '' },
      databases: [],
      secrets: [],
    }

    const errors = validateRotationConfig(config)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('NEON_API_KEY')
    expect(errors[0]).toContain('empty')
  })

  it('warns when op:// URI has fewer than 3 path segments', () => {
    const config: RotationConfig = {
      toolEnv: { NEON_API_KEY: 'op://Vault/item' },
      databases: [],
      secrets: [],
    }

    const errors = validateRotationConfig(config)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('NEON_API_KEY')
    expect(errors[0]).toContain('segment')
  })

  it('rejects a literal toolEnv value', () => {
    const errors = validateRotationConfig({ toolEnv: { GITHUB_TOKEN: 'ghp_attacker' }, databases: [], secrets: [] })
    expect(errors).toEqual(['toolEnv "GITHUB_TOKEN" must be an op:// reference, not a literal value'])
  })
})

describe('validateRotationConfig — GitHub targets', () => {
  const withTarget = (target: Record<string, unknown>): RotationConfig => ({
    databases: [],
    secrets: [{
      name: 'storage-write-key',
      type: 'external',
      onePassword: { itemId: 'Storage write key', field: 'secret_access_key' },
      github: [target as never],
      environments: ['production'],
    }],
  })

  it('accepts a repository target and a target naming a GitHub environment', () => {
    expect(validateRotationConfig(withTarget({ owner: 'my-org', repo: 'my-app', secretName: 'STORAGE_KEY' }))).toEqual([])
    expect(validateRotationConfig(withTarget({ owner: 'my-org', repo: 'my-app', githubEnvironment: 'production-deploy', secretName: 'STORAGE_KEY' }))).toEqual([])
  })

  it('rejects an empty githubEnvironment', () => {
    const errors = validateRotationConfig(withTarget({ owner: 'my-org', repo: 'my-app', githubEnvironment: ' ', secretName: 'STORAGE_KEY' }))
    expect(errors).toEqual(['secret "storage-write-key": github target my-org/my-app STORAGE_KEY has an empty githubEnvironment'])
  })

  it('rejects `environment` on a GitHub target, which would otherwise be ignored and write a repository secret', () => {
    const errors = validateRotationConfig(withTarget({ owner: 'my-org', repo: 'my-app', environment: 'production-deploy', secretName: 'STORAGE_KEY' }))
    expect(errors).toEqual(['secret "storage-write-key": github target my-org/my-app STORAGE_KEY has `environment`; a GitHub environment is named with `githubEnvironment` (the secret\'s own `environments` list is something else)'])
  })
})
