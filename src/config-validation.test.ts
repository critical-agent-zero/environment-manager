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

describe('validateRotationConfig — Neon branches', () => {
  const database = (neon: Record<string, unknown>, field = 'connection_string'): RotationConfig['databases'][number] => ({
    name: 'main',
    neon: { projectId: 'proj-main', roleName: 'app_user', ...neon } as never,
    onePassword: { itemId: 'Database', field },
  })
  const idpClient = (environments: string[], idpDatabase = 'main'): RotationConfig['secrets'][number] => ({
    name: 'web-client-secret',
    type: 'idp-client',
    oidcClientId: 'web-app',
    idpDatabase,
    onePassword: { itemId: 'OIDC', field: 'web_client_secret' },
    environments,
  })
  const validate = (neon: Record<string, unknown>, field?: string): string[] =>
    validateRotationConfig({ databases: [database(neon, field)], secrets: [] })

  describe('accepted', () => {
    it('productionBranchId and previewBranchId, as before', () => {
      expect(validate({ productionBranchId: 'br-prod', previewBranchId: 'br-preview' })).toEqual([])
    })

    it('one of the two alone', () => {
      expect(validate({ productionBranchId: 'br-prod' })).toEqual([])
      expect(validate({ previewBranchId: 'br-preview' })).toEqual([])
    })

    it('neon.branches alone', () => {
      expect(validate({ branches: { live: 'br-live', preview: 'br-preview' } })).toEqual([])
    })

    it('both forms, and the same branch named twice for one environment', () => {
      expect(validate({ productionBranchId: 'br-prod', previewBranchId: 'br-preview', branches: { production: 'br-prod' } })).toEqual([])
    })

    it('several environments on one branch', () => {
      expect(validate({ productionBranchId: 'br-prod', previewBranchId: 'br-preview', branches: { staging: 'br-prod', qa: 'br-prod' } })).toEqual([])
    })
  })

  describe('neon.branches itself', () => {
    it('must be a mapping', () => {
      expect(validate({ branches: ['br-prod'] })).toEqual([
        'database "main": neon.branches must be a mapping from environment name to branch id',
      ])
      expect(validate({ branches: 'br-prod' })).toEqual([
        'database "main": neon.branches must be a mapping from environment name to branch id',
      ])
    })

    it('must give every environment a branch id', () => {
      expect(validate({ branches: { staging: '', qa: 7 } })).toEqual([
        'database "main": neon.branches.staging must be a branch id',
        'database "main": neon.branches.qa must be a branch id',
      ])
    })

    it('must not contradict productionBranchId or previewBranchId', () => {
      expect(validate({ productionBranchId: 'br-prod', branches: { production: 'br-other' } })).toEqual([
        'database "main": neon.branches.production (br-other) and neon.productionBranchId (br-prod) name different branches; keep one',
      ])
      expect(validate({ previewBranchId: 'br-preview', branches: { preview: 'br-other' } })).toEqual([
        'database "main": neon.branches.preview (br-other) and neon.previewBranchId (br-preview) name different branches; keep one',
      ])
    })
  })

  describe('two environments with different branches and one 1Password field', () => {
    it('are refused: only preview has a field of its own', () => {
      expect(validate({ productionBranchId: 'br-prod', previewBranchId: 'br-preview', branches: { staging: 'br-staging' } })).toEqual([
        'database "main": environments production (br-prod) and staging (br-staging) would write the connection strings of different branches to the one 1Password field "connection_string"; environments that share a field must share a branch',
      ])
    })

    it('are refused in neon.branches alone, naming every environment of the field', () => {
      expect(validate({ branches: { live: 'br-live', staging: 'br-staging', qa: 'br-live' } })).toEqual([
        'database "main": environments live (br-live), staging (br-staging) and qa (br-live) would write the connection strings of different branches to the one 1Password field "connection_string"; environments that share a field must share a branch',
      ])
    })

    it('are refused when the field already ends in _preview, which preview then shares with production', () => {
      expect(validate({ productionBranchId: 'br-prod', previewBranchId: 'br-preview' }, 'connection_string_preview')).toEqual([
        'database "main": environments production (br-prod) and preview (br-preview) would write the connection strings of different branches to the one 1Password field "connection_string_preview"; environments that share a field must share a branch',
      ])
    })

    it('are accepted for preview and any other environment, whose fields differ', () => {
      expect(validate({ branches: { live: 'br-live', preview: 'br-preview' } })).toEqual([])
      expect(validate({ previewBranchId: 'br-preview' }, 'connection_string_preview')).toEqual([])
    })

    it('are reported per database', () => {
      const errors = validateRotationConfig({
        databases: [
          database({ productionBranchId: 'br-prod', previewBranchId: 'br-preview' }),
          { ...database({ productionBranchId: 'br-a', branches: { staging: 'br-b' } }), name: 'analytics' },
        ],
        secrets: [],
      })
      expect(errors).toHaveLength(1)
      expect(errors[0]).toContain('database "analytics": environments production (br-a) and staging (br-b)')
    })
  })

  describe('an idp-client secret', () => {
    const both = { productionBranchId: 'br-prod', previewBranchId: 'br-preview' }

    it('is accepted when its idpDatabase has a branch for every environment it lists', () => {
      expect(validateRotationConfig({ databases: [database(both)], secrets: [idpClient(['production', 'preview'])] })).toEqual([])
      expect(validateRotationConfig({
        databases: [database({ ...both, branches: { staging: 'br-prod' } })],
        secrets: [idpClient(['production', 'staging'])],
      })).toEqual([])
    })

    it('is refused when it lists an environment its idpDatabase has no branch for', () => {
      expect(validateRotationConfig({ databases: [database(both)], secrets: [idpClient(['production', 'staging'])] })).toEqual([
        'secret "web-client-secret": lists the environment "staging", but its idpDatabase "main" has no Neon branch for it; add neon.branches.staging to that database, or drop the environment',
      ])
    })

    it('is refused for production or preview too, when the database leaves that branch out', () => {
      expect(validateRotationConfig({ databases: [database({ productionBranchId: 'br-prod' })], secrets: [idpClient(['production', 'preview'])] })).toEqual([
        'secret "web-client-secret": lists the environment "preview", but its idpDatabase "main" has no Neon branch for it; add neon.branches.preview to that database, or drop the environment',
      ])
    })

    it('reports each environment without a branch', () => {
      const errors = validateRotationConfig({ databases: [database(both)], secrets: [idpClient(['staging', 'production', 'qa'])] })
      expect(errors).toHaveLength(2)
      expect(errors[0]).toContain('"staging"')
      expect(errors[1]).toContain('"qa"')
    })

    it('of another type may list any environment', () => {
      const random = { ...idpClient(['production', 'staging']), type: 'random' as const }
      expect(validateRotationConfig({ databases: [database(both)], secrets: [random] })).toEqual([])
    })
  })
})
