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

  describe('names', () => {
    const ACCEPTED = 'toolEnv accepts only NEON_API_KEY and GITHUB_TOKEN'
    const withToolEnv = (toolEnv: Record<string, unknown>): string[] =>
      validateRotationConfig({ toolEnv, databases: [], secrets: [] } as never)

    it('accepts each of the two credentials the tool reads, alone', () => {
      expect(withToolEnv({ NEON_API_KEY: 'op://My Vault/Neon/credential' })).toEqual([])
      expect(withToolEnv({ GITHUB_TOKEN: 'op://My Vault/GitHub/token' })).toEqual([])
    })

    it('refuses any other name, and names the accepted ones', () => {
      expect(withToolEnv({ PGSSLMODE: 'op://My Vault/Database/sslmode' })).toEqual([`toolEnv "PGSSLMODE": ${ACCEPTED}`])
    })

    it.each(['EM_STATE_FILE', 'EM_SCHEDULED', 'EM_DATA_HOME', 'OP_SERVICE_ACCOUNT_TOKEN', 'PATH', 'NODE_OPTIONS'])(
      'refuses %s, which the tool or a program it starts reads for another purpose',
      (name) => {
        expect(withToolEnv({ [name]: 'op://My Vault/item/field' })).toEqual([`toolEnv "${name}": ${ACCEPTED}`])
      },
    )

    it('points OP_VAULT to the `vault` key', () => {
      expect(withToolEnv({ OP_VAULT: 'op://My Vault/item/field' })).toEqual([
        `toolEnv "OP_VAULT": ${ACCEPTED}; name the 1Password vault with the \`vault\` key`,
      ])
    })

    it('compares names exactly', () => {
      expect(withToolEnv({ neon_api_key: 'op://My Vault/Neon/credential' })).toEqual([`toolEnv "neon_api_key": ${ACCEPTED}`])
      expect(withToolEnv({ ' GITHUB_TOKEN': 'op://My Vault/GitHub/token' })).toEqual([`toolEnv " GITHUB_TOKEN": ${ACCEPTED}`])
    })

    it('reports a refused name once, whatever its value', () => {
      expect(withToolEnv({ PGHOST: 'db.example.test' })).toEqual([`toolEnv "PGHOST": ${ACCEPTED}`])
      expect(withToolEnv({ PGHOST: '' })).toEqual([`toolEnv "PGHOST": ${ACCEPTED}`])
      expect(withToolEnv({ PGHOST: null })).toEqual([`toolEnv "PGHOST": ${ACCEPTED}`])
    })

    it('reports every refused name, and still checks the values of the accepted ones', () => {
      expect(withToolEnv({ NEON_API_KEY: 'literal', PGHOST: 'op://My Vault/item/field', GITHUB_TOKEN: 'op://My Vault/GitHub/token', PGUSER: 'x' })).toEqual([
        'toolEnv "NEON_API_KEY" must be an op:// reference, not a literal value',
        `toolEnv "PGHOST": ${ACCEPTED}`,
        `toolEnv "PGUSER": ${ACCEPTED}`,
      ])
    })

    it('quotes the name, so a control character in it stays out of the terminal', () => {
      expect(withToolEnv({ 'A\u001b[2JB': 'op://My Vault/item/field' })).toEqual([`toolEnv "A\\u001b[2JB": ${ACCEPTED}`])
    })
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

// ---------------------------------------------------------------------------
// Shape and identifiers: what must be there, and what an identifier may look
// like before it becomes part of an API path, an `op` argument or a file path.
// ---------------------------------------------------------------------------

type Raw = Record<string, unknown>

const validSecret = (overrides: Raw = {}): Raw => ({
  name: 'session-secret',
  type: 'random',
  onePassword: { itemId: 'App secrets', field: 'session_secret' },
  github: [{ owner: 'my-org', repo: 'my-app', secretName: 'SESSION_SECRET' }],
  environments: ['production'],
  ...overrides,
})

const validDatabase = (overrides: Raw = {}, neon: Raw = {}): Raw => ({
  name: 'main',
  neon: { projectId: 'your-project-id', productionBranchId: 'br-production-id', previewBranchId: 'br-preview-id', roleName: 'app_user', ...neon },
  onePassword: { itemId: 'Database', field: 'connection_string' },
  ...overrides,
})

const check = (config: { databases?: unknown; secrets?: unknown; toolEnv?: unknown; fingerprintKey?: unknown }): string[] =>
  validateRotationConfig({ databases: [], secrets: [], ...config } as never)

const checkSecret = (overrides: Raw): string[] => check({ secrets: [validSecret(overrides)] })
const checkTarget = (target: unknown): string[] => checkSecret({ github: [target] })
const checkDatabase = (overrides: Raw = {}, neon: Raw = {}): string[] => check({ databases: [validDatabase(overrides, neon)] })
const checkServiceAccount = (opServiceAccount: unknown): string[] =>
  checkSecret({ name: 'op-token', type: 'op-service-account', github: undefined, opServiceAccount })
const checkClaudeCode = (claudeCode: unknown): string[] => checkSecret({ claudeCode })

const REPO_NAME_RULE = 'may only contain letters, digits, ".", "_" and "-", and cannot be "." or ".."'
const SECRET_NAME_RULE = 'may only contain letters, digits and "_", and cannot start with a digit'
const NEON_ID_RULE = 'may only contain letters, digits and "-"'
const SEGMENT_RULE = 'cannot be "." or "..", or contain a control character'
const OP_ARGUMENT_RULE = 'cannot start with "-", which `op` would read as an option'

describe('validateRotationConfig: fingerprintKey', () => {
  it('accepts an op:// reference, and a file without the key', () => {
    expect(check({ fingerprintKey: 'op://My Vault/environment-manager/fingerprint_key' })).toEqual([])
    expect(check({})).toEqual([])
    expect(check({ fingerprintKey: undefined })).toEqual([])
  })

  it('refuses a literal value: the key itself does not belong in the file', () => {
    const LITERAL = ['fingerprintKey must be an op:// reference, not a literal value']
    expect(check({ fingerprintKey: '0123456789abcdef0123456789abcdef' })).toEqual(LITERAL)
    expect(check({ fingerprintKey: 'https://example.test/key' })).toEqual(LITERAL)
    expect(check({ fingerprintKey: ' op://My Vault/environment-manager/fingerprint_key' })).toEqual(LITERAL)
  })

  it('refuses a value that is not text, without throwing', () => {
    const LITERAL = ['fingerprintKey must be an op:// reference, not a literal value']
    expect(check({ fingerprintKey: 7 })).toEqual(LITERAL)
    expect(check({ fingerprintKey: true })).toEqual(LITERAL)
    expect(check({ fingerprintKey: ['op://My Vault/environment-manager/fingerprint_key'] })).toEqual(LITERAL)
    expect(check({ fingerprintKey: { ref: 'op://My Vault/environment-manager/fingerprint_key' } })).toEqual(LITERAL)
  })

  it('refuses a key with no value, which is not the same as no key', () => {
    expect(check({ fingerprintKey: null })).toEqual(['fingerprintKey has an empty value'])
    expect(check({ fingerprintKey: '' })).toEqual(['fingerprintKey has an empty value'])
  })

  it('refuses a reference without a vault, an item and a field', () => {
    expect(check({ fingerprintKey: 'op://My Vault/environment-manager' })).toEqual([
      'fingerprintKey op:// URI should have at least 3 path segments (vault/item/field), got 2',
    ])
  })

  it('is reported beside the other problems of the file', () => {
    expect(check({ fingerprintKey: 'literal', toolEnv: { NEON_API_KEY: 'literal' }, secrets: 'x' })).toEqual([
      'toolEnv "NEON_API_KEY" must be an op:// reference, not a literal value',
      'fingerprintKey must be an op:// reference, not a literal value',
      'secrets must be a list',
    ])
  })
})

describe('validateRotationConfig: shape', () => {
  it('accepts a complete secret and a complete database', () => {
    expect(check({ secrets: [validSecret()], databases: [validDatabase()] })).toEqual([])
  })

  it('refuses databases or secrets that are not lists', () => {
    expect(check({ databases: { main: {} } })).toEqual(['databases must be a list'])
    expect(check({ secrets: 'session-secret' })).toEqual(['secrets must be a list'])
  })

  it('refuses an entry that is not a mapping, by its position', () => {
    expect(check({ secrets: ['session-secret', null] })).toEqual([
      'secrets[0] must be a mapping',
      'secrets[1] must be a mapping',
    ])
    expect(check({ databases: [['main']] })).toEqual(['databases[0] must be a mapping'])
  })

  it('refuses a toolEnv that is not a mapping, and a value that is not text, without throwing', () => {
    expect(check({ toolEnv: ['op://My Vault/Neon/credential'] })).toEqual(['toolEnv must be a mapping from variable name to op:// reference'])
    expect(check({ toolEnv: { NEON_API_KEY: 7, GITHUB_TOKEN: null } })).toEqual([
      'toolEnv "NEON_API_KEY" must be an op:// reference, not a literal value',
      'toolEnv "GITHUB_TOKEN" has an empty value',
    ])
  })

  describe('a secret', () => {
    it('needs a name; without one it is named by its position', () => {
      expect(checkSecret({ name: undefined })).toEqual(['secrets[0]: name must be a non-empty string'])
      expect(checkSecret({ name: '' })).toEqual(['secrets[0]: name must be a non-empty string'])
      expect(checkSecret({ name: 7 })).toEqual(['secrets[0]: name must be a non-empty string'])
    })

    // The commands print the name as it is, in the list of what a rotation did or will do.
    it('cannot have a control character in its name', () => {
      expect(checkSecret({ name: '\u001b[1A\u001b[2K\rsession-secret' })).toEqual([
        'secret "\\u001b[1A\\u001b[2K\\rsession-secret": name cannot contain a control character',
      ])
      for (const name of ['two\nlines', 'a\tb', 'a\u0000b', 'a\u007fb']) {
        expect(checkSecret({ name })).toEqual([`secret ${JSON.stringify(name)}: name cannot contain a control character`])
      }
      expect(checkSecret({ name: 'Session secret (web), v2: é' })).toEqual([])
    })

    // U+009B is an escape sequence introducer in one character, and U+0085 a line break.
    // Named by code point, so the reporter never prints the character itself.
    it.each([
      ['U+0080', '\u0080'],
      ['U+0085', '\u0085'],
      ['U+009B', '\u009b'],
      ['U+009F', '\u009f'],
    ])('cannot have the C1 control %s in its name', (_codePoint, control) => {
      const name = `session${control}2Ksecret`
      expect(checkSecret({ name })).toEqual([`secret ${JSON.stringify(name)}: name cannot contain a control character`])
    })

    it('may have the characters either side of the control characters in its name', () => {
      for (const name of ['a b', 'a~b', 'a\u00a0b', 'a\u00a1b']) expect(checkSecret({ name })).toEqual([])
    })

    it('is named in a message as JSON, so a name cannot add a line of its own to the list', () => {
      expect(checkSecret({ name: 'a"\n  x b', type: 'randm' })).toEqual([
        'secret "a\\"\\n  x b": name cannot contain a control character',
        'secret "a\\"\\n  x b": type "randm" must be one of random, idp-client, external, op-service-account and github-pat',
      ])
    })

    it('needs a known type', () => {
      const types = 'random, idp-client, external, op-service-account and github-pat'
      expect(checkSecret({ type: undefined })).toEqual([`secret "session-secret": type must be one of ${types}`])
      expect(checkSecret({ type: 'randm' })).toEqual([`secret "session-secret": type "randm" must be one of ${types}`])
    })

    it('accepts every known type', () => {
      for (const type of ['random', 'external', 'op-service-account', 'github-pat']) {
        expect(checkSecret({ type })).toEqual([])
      }
      // An idp-client secret also names its client and its database: see further down.
      expect(check({ databases: [validDatabase()], secrets: [validSecret({ type: 'idp-client', oidcClientId: 'web-app', idpDatabase: 'main' })] })).toEqual([])
    })

    it('needs an environments list of names', () => {
      const message = 'secret "session-secret": environments must be a list of environment names'
      expect(checkSecret({ environments: undefined })).toEqual([message])
      expect(checkSecret({ environments: 'production' })).toEqual([message])
      expect(checkSecret({ environments: ['production', 7] })).toEqual([message])
      expect(checkSecret({ environments: [''] })).toEqual([message])
    })

    it('may list no environment, and then belongs to none', () => {
      expect(checkSecret({ environments: [] })).toEqual([])
    })

    // `rotate` hands it to the random generator as it is, after the databases of the same run were rotated.
    describe('byteLength', () => {
      const refused = (given: string): string[] =>
        [`secret "session-secret": byteLength ${given} must be a whole number of 16 or more; leave it out for 32`]

      it('is optional', () => {
        expect(checkSecret({ byteLength: undefined })).toEqual([])
      })

      it.each([16, 24, 32, 64, 1024])('accepts %i', (byteLength) => {
        expect(checkSecret({ byteLength })).toEqual([])
        expect(checkSecret({ byteLength, format: 'alphanumeric' })).toEqual([])
      })

      it.each([15, 8, 1, 0, -1, -32])('refuses %i: a value that short is an empty secret, or one that can be guessed', (byteLength) => {
        expect(checkSecret({ byteLength })).toEqual(refused(String(byteLength)))
      })

      it.each([
        ['a fraction', 16.5, '16.5'],
        ['a number written as text', '32', '"32"'],
        ['a key with no value', null, 'null'],
        ['a value that is not a number', true, 'true'],
        ['a list', [32], '[32]'],
        ['not-a-number', Number.NaN, 'NaN'],
        ['infinity', Number.POSITIVE_INFINITY, 'Infinity'],
      ])('refuses %s: the random generator would throw in the middle of a rotation', (_what, byteLength, given) => {
        expect(checkSecret({ byteLength })).toEqual(refused(given))
      })

      it.each(['random', 'external', 'op-service-account', 'github-pat'])('is checked on a %s secret, whether or not rotate generates its value', (type) => {
        expect(checkSecret({ type, byteLength: 8 })).toEqual(refused('8'))
      })

      it('is checked on an idp-client secret', () => {
        const secret = validSecret({ type: 'idp-client', oidcClientId: 'web-app', idpDatabase: 'main', byteLength: 0 })
        expect(check({ databases: [validDatabase()], secrets: [secret] })).toEqual(refused('0'))
      })
    })

    it('may leave out onePassword, github and claudeCode', () => {
      expect(checkSecret({ onePassword: undefined, github: undefined })).toEqual([])
    })

    it('needs github to be a list of mappings when it is there', () => {
      expect(checkSecret({ github: { owner: 'my-org', repo: 'my-app', secretName: 'SESSION_SECRET' } })).toEqual([
        'secret "session-secret": github must be a list of mappings',
      ])
      expect(checkSecret({ github: ['my-org/my-app'] })).toEqual(['secret "session-secret": github[0] must be a mapping'])
    })

    it('needs onePassword to be a mapping with itemId and field when it is there', () => {
      expect(checkSecret({ onePassword: 'App secrets' })).toEqual(['secret "session-secret": onePassword must be a mapping with itemId and field'])
      expect(checkSecret({ onePassword: {} })).toEqual([
        'secret "session-secret": onePassword.itemId is required',
        'secret "session-secret": onePassword.field is required',
      ])
    })

    it('reports every problem of an entry, and of every entry', () => {
      expect(check({ secrets: [validSecret({ type: 'randm', environments: undefined }), validSecret({ name: 'api-key', environments: 'production' })] })).toEqual([
        'secret "session-secret": type "randm" must be one of random, idp-client, external, op-service-account and github-pat',
        'secret "session-secret": environments must be a list of environment names',
        'secret "api-key": environments must be a list of environment names',
      ])
    })
  })

  describe('an idp-client secret', () => {
    const idpClient = (overrides: Raw = {}): Raw =>
      validSecret({ name: 'web-client-secret', type: 'idp-client', oidcClientId: 'web-app', idpDatabase: 'main', ...overrides })
    const checkIdpClient = (overrides: Raw = {}, databases: unknown[] = [validDatabase()]): string[] =>
      check({ databases, secrets: [idpClient(overrides)] })

    it('is accepted with the id of its client and the name of one of the databases', () => {
      expect(checkIdpClient()).toEqual([])
    })

    // Without either, a rotation would put the new secret in 1Password and write it to no database.
    it('needs oidcClientId and idpDatabase', () => {
      expect(checkIdpClient({ oidcClientId: undefined, idpDatabase: undefined })).toEqual([
        'secret "web-client-secret": oidcClientId is required',
        'secret "web-client-secret": idpDatabase is required',
      ])
      expect(checkIdpClient({ oidcClientId: '', idpDatabase: 7 })).toEqual([
        'secret "web-client-secret": oidcClientId must be a non-empty string',
        'secret "web-client-secret": idpDatabase must be a non-empty string',
      ])
      expect(checkIdpClient({ oidcClientId: undefined, idpDatabase: undefined, secretStorage: 'sha256' })).toHaveLength(2)
    })

    // The commands print the id as it is, beside the name of its secret.
    it('cannot have a control character in oidcClientId', () => {
      expect(checkIdpClient({ oidcClientId: 'web\u001b[2K' })).toEqual([
        'secret "web-client-secret": oidcClientId "web\\u001b[2K" cannot contain a control character',
      ])
      expect(checkIdpClient({ oidcClientId: 'web\u009b2K' })).toEqual([
        `secret "web-client-secret": oidcClientId ${JSON.stringify('web\u009b2K')} cannot contain a control character`,
      ])
      expect(checkIdpClient({ oidcClientId: 'Web app (EU)' })).toEqual([])
    })

    it('needs idpDatabase to be the name of one of the databases', () => {
      expect(checkIdpClient({ idpDatabase: 'mian' })).toEqual([
        'secret "web-client-secret": idpDatabase "mian" is not a database in rotation.yaml (databases: "main")',
      ])
      expect(checkIdpClient({ idpDatabase: 'analytics' }, [validDatabase(), validDatabase({ name: 'analytics' })])).toEqual([])
      expect(checkIdpClient({ idpDatabase: 'mian' }, [validDatabase(), validDatabase({ name: 'analytics' })])).toEqual([
        'secret "web-client-secret": idpDatabase "mian" is not a database in rotation.yaml (databases: "main", "analytics")',
      ])
      expect(checkIdpClient({}, [])).toEqual([
        'secret "web-client-secret": idpDatabase "main" is not a database in rotation.yaml (it defines no database)',
      ])
    })

    it('quotes the names of the databases there are, so a name that is refused cannot add a line of its own', () => {
      expect(checkIdpClient({ idpDatabase: 'mian' }, [validDatabase({ name: 'main\n  x secret "other"' })])).toEqual([
        'database "main\\n  x secret \\"other\\"": name cannot contain a control character',
        'secret "web-client-secret": idpDatabase "mian" is not a database in rotation.yaml (databases: "main\\n  x secret \\"other\\"")',
      ])
    })

    it('is not asked for branches of a database whose neon key is refused already', () => {
      expect(checkIdpClient({}, [validDatabase({ neon: undefined })])).toEqual(['database "main": neon must be a mapping'])
    })

    it('of another type needs neither key', () => {
      expect(checkSecret({ oidcClientId: undefined, idpDatabase: undefined })).toEqual([])
      expect(checkSecret({ idpDatabase: 'mian' })).toEqual([])
    })
  })

  describe('a database', () => {
    it('needs a name', () => {
      expect(checkDatabase({ name: undefined })).toEqual(['databases[0]: name must be a non-empty string'])
    })

    it('cannot have a control character in its name', () => {
      expect(checkDatabase({ name: 'main\u001b[1A\u001b[2K\r' })).toEqual([
        'database "main\\u001b[1A\\u001b[2K\\r": name cannot contain a control character',
      ])
      expect(checkDatabase({ name: 'main\u009b2K' })).toEqual([
        `database ${JSON.stringify('main\u009b2K')}: name cannot contain a control character`,
      ])
      expect(checkDatabase({ name: 'Main database (EU)' })).toEqual([])
    })

    it('needs a neon mapping', () => {
      expect(checkDatabase({ neon: undefined })).toEqual(['database "main": neon must be a mapping'])
      expect(checkDatabase({ neon: 'your-project-id' })).toEqual(['database "main": neon must be a mapping'])
    })

    it('needs neon.projectId and neon.roleName', () => {
      expect(checkDatabase({}, { projectId: undefined, roleName: undefined })).toEqual([
        'database "main": neon.projectId is required',
        'database "main": neon.roleName is required',
      ])
      expect(checkDatabase({}, { projectId: 7, roleName: '' })).toEqual([
        'database "main": neon.projectId must be a non-empty string',
        'database "main": neon.roleName must be a non-empty string',
      ])
    })

    it('needs a branch, in either form', () => {
      const message = 'database "main": neon names no branch; give it productionBranchId, previewBranchId or an entry under branches'
      expect(checkDatabase({}, { productionBranchId: undefined, previewBranchId: undefined })).toEqual([message])
      expect(checkDatabase({}, { productionBranchId: undefined, previewBranchId: undefined, branches: {} })).toEqual([message])
      expect(checkDatabase({}, { productionBranchId: undefined, previewBranchId: undefined, branches: { staging: 'br-staging-id' } })).toEqual([])
      expect(checkDatabase({}, { previewBranchId: undefined })).toEqual([])
    })

    it('needs productionBranchId and previewBranchId to be branch ids when they are there', () => {
      expect(checkDatabase({}, { productionBranchId: '', previewBranchId: 7 })).toEqual([
        'database "main": neon.productionBranchId must be a branch id',
        'database "main": neon.previewBranchId must be a branch id',
      ])
    })

    it('needs onePassword with itemId and field', () => {
      expect(checkDatabase({ onePassword: undefined })).toEqual(['database "main": onePassword must be a mapping with itemId and field'])
      expect(checkDatabase({ onePassword: { itemId: 'Database' } })).toEqual(['database "main": onePassword.field is required'])
    })
  })
})

describe('validateRotationConfig: GitHub identifiers', () => {
  it('accept the characters GitHub allows in an owner or a repository name', () => {
    expect(checkTarget({ owner: 'My-Org', repo: 'my.app_2', secretName: 'SESSION_SECRET' })).toEqual([])
    expect(checkTarget({ owner: 'my-org', repo: '.github', secretName: '_secret1' })).toEqual([])
  })

  it('need owner, repo and secretName', () => {
    expect(checkTarget({})).toEqual([
      'secret "session-secret": github[0].owner is required',
      'secret "session-secret": github[0].repo is required',
      'secret "session-secret": github[0].secretName is required',
    ])
    expect(checkTarget({ owner: '', repo: 7, secretName: null })).toEqual([
      'secret "session-secret": github[0].owner must be a non-empty string',
      'secret "session-secret": github[0].repo must be a non-empty string',
      'secret "session-secret": github[0].secretName must be a non-empty string',
    ])
  })

  it.each(['.', '..', 'my-org/other', 'my org', 'my-org?x=1', 'my-org#x', 'my-org%2F..', 'my-org\n'])('refuse the owner %j', (owner) => {
    expect(checkTarget({ owner, repo: 'my-app', secretName: 'SESSION_SECRET' })).toEqual([
      `secret "session-secret": github[0].owner ${JSON.stringify(owner)} ${REPO_NAME_RULE}`,
    ])
  })

  it.each(['.', '..', 'my-app/..', '../other-app', 'my-app?x=1', 'my-app#x'])('refuse the repo %j', (repo) => {
    expect(checkTarget({ owner: 'my-org', repo, secretName: 'SESSION_SECRET' })).toEqual([
      `secret "session-secret": github[0].repo ${JSON.stringify(repo)} ${REPO_NAME_RULE}`,
    ])
  })

  it.each(['1SECRET', 'SESSION-SECRET', 'SESSION SECRET', 'SESSION/../x', '..', 'SESSION.SECRET'])('refuse the secretName %j', (secretName) => {
    expect(checkTarget({ owner: 'my-org', repo: 'my-app', secretName })).toEqual([
      `secret "session-secret": github[0].secretName ${JSON.stringify(secretName)} ${SECRET_NAME_RULE}`,
    ])
  })

  it('report a target with `environment` whose other keys are not text, without throwing', () => {
    const noText = Object.create(null)
    expect(checkTarget({ owner: noText, repo: ['my-app'], environment: 'production-deploy' })).toEqual([
      'secret "session-secret": github[0].owner must be a non-empty string',
      'secret "session-secret": github[0].repo must be a non-empty string',
      'secret "session-secret": github[0].secretName is required',
      'secret "session-secret": github target {}/["my-app"] undefined has `environment`; a GitHub environment is named with `githubEnvironment` (the secret\'s own `environments` list is something else)',
    ])
  })

  it('name the target by its position in the list', () => {
    expect(checkSecret({ github: [{ owner: 'my-org', repo: 'my-app', secretName: 'A' }, { owner: 'my-org', repo: '..', secretName: 'B' }] })).toEqual([
      `secret "session-secret": github[1].repo ".." ${REPO_NAME_RULE}`,
    ])
  })

  it('accept a githubEnvironment with spaces and other punctuation', () => {
    expect(checkTarget({ owner: 'my-org', repo: 'my-app', secretName: 'A', githubEnvironment: 'Production deploy (eu)' })).toEqual([])
  })

  it.each(['.', '..', 'production\ndeploy', 'production\u0000', 'production\u007f'])('refuse the githubEnvironment %j', (githubEnvironment) => {
    expect(checkTarget({ owner: 'my-org', repo: 'my-app', secretName: 'A', githubEnvironment })).toEqual([
      `secret "session-secret": github[0].githubEnvironment ${JSON.stringify(githubEnvironment)} ${SEGMENT_RULE}`,
    ])
  })
})

describe('validateRotationConfig: Neon identifiers', () => {
  it.each(['proj/other', '..', 'your_project', 'your project', 'proj?x=1', 'proj#x'])('refuse the projectId %j', (projectId) => {
    expect(checkDatabase({}, { projectId })).toEqual([
      `database "main": neon.projectId ${JSON.stringify(projectId)} ${NEON_ID_RULE}`,
    ])
  })

  it.each(['br/other', '..', 'br-1/roles/admin', 'br?x'])('refuse the branch id %j in productionBranchId, previewBranchId and branches', (id) => {
    expect(checkDatabase({}, { productionBranchId: id })).toEqual([
      `database "main": neon.productionBranchId ${JSON.stringify(id)} ${NEON_ID_RULE}`,
    ])
    expect(checkDatabase({}, { previewBranchId: id })).toEqual([
      `database "main": neon.previewBranchId ${JSON.stringify(id)} ${NEON_ID_RULE}`,
    ])
    expect(checkDatabase({}, { branches: { staging: id } })).toEqual([
      `database "main": neon.branches.staging ${JSON.stringify(id)} ${NEON_ID_RULE}`,
    ])
  })

  it('accept a role name with characters a Postgres role may have', () => {
    expect(checkDatabase({}, { roleName: 'App User@eu' })).toEqual([])
  })

  it.each(['.', '..', 'app\nuser', 'app\u0000'])('refuse the roleName %j', (roleName) => {
    expect(checkDatabase({}, { roleName })).toEqual([
      `database "main": neon.roleName ${JSON.stringify(roleName)} ${SEGMENT_RULE}`,
    ])
  })
})

describe('validateRotationConfig: op arguments', () => {
  it('accept an item name with spaces and a section.field', () => {
    expect(checkSecret({ onePassword: { itemId: 'App secrets', field: 'api.key' } })).toEqual([])
  })

  it('refuse an itemId or a field that starts with "-", for a secret and for a database', () => {
    expect(checkSecret({ onePassword: { itemId: '--vault=Other', field: '-f' } })).toEqual([
      `secret "session-secret": onePassword.itemId "--vault=Other" ${OP_ARGUMENT_RULE}`,
      `secret "session-secret": onePassword.field "-f" ${OP_ARGUMENT_RULE}`,
    ])
    expect(checkDatabase({ onePassword: { itemId: '-x', field: '--reveal' } })).toEqual([
      `database "main": onePassword.itemId "-x" ${OP_ARGUMENT_RULE}`,
      `database "main": onePassword.field "--reveal" ${OP_ARGUMENT_RULE}`,
    ])
  })

  it('refuse an empty itemId or field', () => {
    expect(checkSecret({ onePassword: { itemId: '', field: 7 } })).toEqual([
      'secret "session-secret": onePassword.itemId must be a non-empty string',
      'secret "session-secret": onePassword.field must be a non-empty string',
    ])
  })
})

describe('validateRotationConfig: opServiceAccount', () => {
  const complete = {
    accountName: 'my-app-automation',
    vault: 'My Vault',
    permissions: 'read_items',
    expiresIn: '90d',
    settingsLocalPath: '.claude/settings.local.json',
    githubRepo: 'my-org/my-app',
    githubSecretName: 'OP_SERVICE_ACCOUNT_TOKEN',
  }

  /** What every block needs: the account that `rotate` creates. */
  const account = { accountName: 'my-app-automation', vault: 'My Vault', permissions: 'read_items', expiresIn: '90d' }
  const pair = { githubRepo: 'my-org/my-app', githubSecretName: 'OP_SERVICE_ACCOUNT_TOKEN' }

  it('accepts the complete block', () => {
    expect(checkServiceAccount(complete)).toEqual([])
  })

  it('is not required: an entry without the block is checked as any other secret', () => {
    expect(checkSecret({ name: 'op-token', type: 'op-service-account', opServiceAccount: undefined })).toEqual([])
  })

  it('needs accountName, vault, permissions and expiresIn', () => {
    expect(checkServiceAccount({})).toEqual([
      'secret "op-token": opServiceAccount.accountName is required',
      'secret "op-token": opServiceAccount.vault is required',
      'secret "op-token": opServiceAccount.permissions is required',
      'secret "op-token": opServiceAccount.expiresIn is required',
    ])
    expect(checkServiceAccount({ ...pair, settingsLocalPath: '.claude/settings.local.json', accountName: 'my-app-automation' })).toEqual([
      'secret "op-token": opServiceAccount.vault is required',
      'secret "op-token": opServiceAccount.permissions is required',
      'secret "op-token": opServiceAccount.expiresIn is required',
    ])
  })

  it.each(['vault', 'permissions', 'expiresIn'])('refuses a %s that is empty or not text', (key) => {
    const message = `secret "op-token": opServiceAccount.${key} must be a non-empty string`
    expect(checkServiceAccount({ ...complete, [key]: '' })).toEqual([message])
    expect(checkServiceAccount({ ...complete, [key]: 90 })).toEqual([message])
    expect(checkServiceAccount({ ...complete, [key]: null })).toEqual([message])
  })

  it('needs the four keys on an entry of another type too, where the block is not used', () => {
    expect(checkSecret({ opServiceAccount: { settingsLocalPath: '.claude/settings.local.json' } })).toEqual([
      'secret "session-secret": opServiceAccount.accountName is required',
      'secret "session-secret": opServiceAccount.vault is required',
      'secret "session-secret": opServiceAccount.permissions is required',
      'secret "session-secret": opServiceAccount.expiresIn is required',
    ])
  })

  describe('where the token goes', () => {
    it('may leave out settingsLocalPath, the GitHub pair, or both', () => {
      expect(checkServiceAccount({ ...account, ...pair })).toEqual([])
      expect(checkServiceAccount({ ...account, settingsLocalPath: '.claude/settings.local.json' })).toEqual([])
      expect(checkServiceAccount(account)).toEqual([])
    })

    it('accepts a githubEnvironment beside the pair, with spaces and other punctuation', () => {
      expect(checkServiceAccount({ ...account, ...pair, githubEnvironment: 'production-deploy' })).toEqual([])
      expect(checkServiceAccount({ ...complete, githubEnvironment: 'Production deploy (eu)' })).toEqual([])
    })

    it('refuses githubRepo without githubSecretName, and githubSecretName without githubRepo', () => {
      expect(checkServiceAccount({ ...account, githubRepo: 'my-org/my-app' })).toEqual([
        'secret "op-token": opServiceAccount has githubRepo but no githubSecretName; give both, or neither for no GitHub secret of its own',
      ])
      expect(checkServiceAccount({ ...account, githubSecretName: 'OP_SERVICE_ACCOUNT_TOKEN' })).toEqual([
        'secret "op-token": opServiceAccount has githubSecretName but no githubRepo; give both, or neither for no GitHub secret of its own',
      ])
    })

    it('refuses a githubEnvironment without the pair: there is no repository for it to be an environment of', () => {
      expect(checkServiceAccount({ ...account, githubEnvironment: 'production-deploy' })).toEqual([
        'secret "op-token": opServiceAccount.githubEnvironment needs githubRepo and githubSecretName, the secret it puts in that environment',
      ])
    })

    it('reports half a pair once when a githubEnvironment is there too', () => {
      expect(checkServiceAccount({ ...account, githubRepo: 'my-org/my-app', githubEnvironment: 'production-deploy' })).toEqual([
        'secret "op-token": opServiceAccount has githubRepo but no githubSecretName; give both, or neither for no GitHub secret of its own',
      ])
    })

    it.each(['', '   ', 7, null, ['production-deploy']])('refuses the empty githubEnvironment %j', (githubEnvironment) => {
      expect(checkServiceAccount({ ...complete, githubEnvironment })).toEqual([
        'secret "op-token": opServiceAccount has an empty githubEnvironment',
      ])
    })

    it.each(['.', '..', 'production\ndeploy', 'production\u0000'])('refuses the githubEnvironment %j', (githubEnvironment) => {
      expect(checkServiceAccount({ ...complete, githubEnvironment })).toEqual([
        `secret "op-token": opServiceAccount.githubEnvironment ${JSON.stringify(githubEnvironment)} ${SEGMENT_RULE}`,
      ])
    })

    it('refuses `environment`, which would be ignored and leave the token a repository secret', () => {
      const message = 'secret "op-token": opServiceAccount has `environment`; a GitHub environment is named with `githubEnvironment` (the secret\'s own `environments` list is something else)'
      expect(checkServiceAccount({ ...complete, environment: 'production-deploy' })).toEqual([message])
      expect(checkServiceAccount({ ...complete, environment: 'production-deploy', githubEnvironment: 'production-deploy' })).toEqual([message])
      expect(checkServiceAccount({ ...account, environment: null })).toEqual([message])
    })

    it.each(['my-app', 'my-org/my-app/extra', 'my-org//my-app', 'my-org/my-app/'])('refuses the githubRepo %j, which is not owner/repo', (githubRepo) => {
      expect(checkServiceAccount({ ...complete, githubRepo })).toEqual([
        `secret "op-token": opServiceAccount.githubRepo ${JSON.stringify(githubRepo)} must be one owner and one repository, as \`owner/repo\``,
      ])
    })

    it('reports every problem of the block', () => {
      expect(checkServiceAccount({ accountName: '--raw', vault: 'My Vault', githubRepo: 'my-app', environment: 'production-deploy', settingsLocalPath: '' })).toEqual([
        `secret "op-token": opServiceAccount.accountName "--raw" ${OP_ARGUMENT_RULE}`,
        'secret "op-token": opServiceAccount.permissions is required',
        'secret "op-token": opServiceAccount.expiresIn is required',
        'secret "op-token": opServiceAccount.settingsLocalPath must be a non-empty string',
        'secret "op-token": opServiceAccount.githubRepo "my-app" must be one owner and one repository, as `owner/repo`',
        'secret "op-token": opServiceAccount has githubRepo but no githubSecretName; give both, or neither for no GitHub secret of its own',
        'secret "op-token": opServiceAccount has `environment`; a GitHub environment is named with `githubEnvironment` (the secret\'s own `environments` list is something else)',
      ])
    })
  })

  it('must be a mapping', () => {
    expect(checkServiceAccount('my-app-automation')).toEqual(['secret "op-token": opServiceAccount must be a mapping'])
  })

  it('refuses an accountName that is empty or starts with "-"', () => {
    expect(checkServiceAccount({ ...complete, accountName: '' })).toEqual([
      'secret "op-token": opServiceAccount.accountName must be a non-empty string',
    ])
    expect(checkServiceAccount({ ...complete, accountName: '--raw' })).toEqual([
      `secret "op-token": opServiceAccount.accountName "--raw" ${OP_ARGUMENT_RULE}`,
    ])
  })

  it.each(['my-org/..', '../my-app', './my-app', 'my-org/my app', 'my-org/my-app?x', '/my-app'])('refuses the githubRepo %j', (githubRepo) => {
    expect(checkServiceAccount({ ...complete, githubRepo })).toEqual([
      `secret "op-token": opServiceAccount.githubRepo ${JSON.stringify(githubRepo)}: the owner and the repository ${REPO_NAME_RULE}`,
    ])
  })

  it('refuses a githubRepo that is not text', () => {
    expect(checkServiceAccount({ ...complete, githubRepo: ['my-org', 'my-app'] })).toEqual([
      'secret "op-token": opServiceAccount.githubRepo must be a non-empty string',
    ])
  })

  it.each(['1TOKEN', 'OP-TOKEN', 'OP_TOKEN/../x', '..'])('refuses the githubSecretName %j', (githubSecretName) => {
    expect(checkServiceAccount({ ...complete, githubSecretName })).toEqual([
      `secret "op-token": opServiceAccount.githubSecretName ${JSON.stringify(githubSecretName)} ${SECRET_NAME_RULE}`,
    ])
  })

  describe('settingsLocalPath', () => {
    const RULE = 'must be a relative path to a file inside the repository'

    it.each(['.claude/settings.local.json', 'settings.local.json', './.claude/settings.local.json', 'tools/../.claude/settings.local.json'])('accepts %j', (settingsLocalPath) => {
      expect(checkServiceAccount({ ...complete, settingsLocalPath })).toEqual([])
    })

    it.each([
      '/etc/settings.json',
      'C:settings.json',
      '../other-repo/.claude/settings.local.json',
      '.claude/../../settings.local.json',
      '..',
      '.',
      './',
      'C:\\Users\\settings.json',
      '..\\settings.json',
      '\\\\server\\share\\settings.json',
    ])('refuses %j', (settingsLocalPath) => {
      expect(checkServiceAccount({ ...complete, settingsLocalPath })).toEqual([
        `secret "op-token": opServiceAccount.settingsLocalPath ${JSON.stringify(settingsLocalPath)} ${RULE}`,
      ])
    })

    it('refuses one that is empty or not text', () => {
      expect(checkServiceAccount({ ...complete, settingsLocalPath: '' })).toEqual([
        'secret "op-token": opServiceAccount.settingsLocalPath must be a non-empty string',
      ])
      expect(checkServiceAccount({ ...complete, settingsLocalPath: 7 })).toEqual([
        'secret "op-token": opServiceAccount.settingsLocalPath must be a non-empty string',
      ])
      // `settingsLocalPath:` with nothing after it: a key that is there must name a file.
      expect(checkServiceAccount({ ...complete, settingsLocalPath: null })).toEqual([
        'secret "op-token": opServiceAccount.settingsLocalPath must be a non-empty string',
      ])
    })
  })
})

describe('validateRotationConfig: claudeCode', () => {
  it('accepts a mapping with envVar, with header, and with a headerPrefix', () => {
    expect(checkClaudeCode([
      { mcpServer: 'docs', envVar: 'DOCS_API_KEY' },
      { mcpServer: 'docs-remote', header: 'Authorization', headerPrefix: 'Bearer ' },
    ])).toEqual([])
  })

  it('must be a list of mappings', () => {
    expect(checkClaudeCode({ mcpServer: 'docs', envVar: 'DOCS_API_KEY' })).toEqual(['secret "session-secret": claudeCode must be a list of mappings'])
    expect(checkClaudeCode(['docs'])).toEqual(['secret "session-secret": claudeCode[0] must be a mapping'])
  })

  it('needs an mcpServer', () => {
    expect(checkClaudeCode([{ envVar: 'DOCS_API_KEY' }])).toEqual(['secret "session-secret": claudeCode[0].mcpServer is required'])
    expect(checkClaudeCode([{ mcpServer: '', envVar: 'DOCS_API_KEY' }])).toEqual(['secret "session-secret": claudeCode[0].mcpServer must be a non-empty string'])
  })

  it('needs envVar or header', () => {
    expect(checkClaudeCode([{ mcpServer: 'docs' }, { mcpServer: 'docs', headerPrefix: 'Bearer ' }])).toEqual([
      'secret "session-secret": claudeCode[0] needs envVar or header',
      'secret "session-secret": claudeCode[1] needs envVar or header',
    ])
  })

  it.each(['mcpServer', 'envVar', 'header'])('refuses __proto__ as the %s: setting it would change no key of the file', (key) => {
    expect(checkClaudeCode([{ mcpServer: 'docs', envVar: 'DOCS_API_KEY', [key]: '__proto__' }])).toEqual([
      `secret "session-secret": claudeCode[0].${key} "__proto__" is not a key that can be set in ~/.claude.json`,
    ])
  })

  it('accepts names that only look special', () => {
    expect(checkClaudeCode([{ mcpServer: 'constructor', envVar: 'toString' }, { mcpServer: 'docs', header: 'constructor' }])).toEqual([])
  })

  it('needs envVar, header and headerPrefix to be text when they are there', () => {
    expect(checkClaudeCode([{ mcpServer: 'docs', envVar: '' }])).toEqual(['secret "session-secret": claudeCode[0].envVar must be a non-empty string'])
    expect(checkClaudeCode([{ mcpServer: 'docs', header: 7 }])).toEqual(['secret "session-secret": claudeCode[0].header must be a non-empty string'])
    expect(checkClaudeCode([{ mcpServer: 'docs', header: 'Authorization', headerPrefix: 7 }])).toEqual(['secret "session-secret": claudeCode[0].headerPrefix must be text'])
  })
})

describe('validateRotationConfig: secretStorage', () => {
  const idpClient = (overrides: Raw = {}): Raw => ({
    name: 'web-client-secret',
    type: 'idp-client',
    oidcClientId: 'web-app',
    idpDatabase: 'main',
    onePassword: { itemId: 'OIDC', field: 'web_client_secret' },
    environments: ['production'],
    ...overrides,
  })
  const checkIdpClient = (overrides: Raw): string[] => check({ databases: [validDatabase()], secrets: [idpClient(overrides)] })

  it('is optional: an idp-client secret without it is accepted', () => {
    expect(checkIdpClient({})).toEqual([])
  })

  it.each(['plaintext', 'sha256'])('accepts %s', (secretStorage) => {
    expect(checkIdpClient({ secretStorage })).toEqual([])
  })

  it.each([
    ['another algorithm', 'md5', '"md5"'],
    ['another spelling', 'SHA256', '"SHA256"'],
    ['the prefix of a stored value', 'sha256:', '"sha256:"'],
    ['an empty value', '', '""'],
    ['a key with no value', null, 'null'],
    ['a value that is not text', true, 'true'],
    ['a number', 256, '256'],
    ['a list', ['sha256'], '["sha256"]'],
  ])('refuses %s, and names the secret', (_what, secretStorage, shown) => {
    expect(checkIdpClient({ secretStorage })).toEqual([
      `secret "web-client-secret": secretStorage ${shown} must be plaintext or sha256`,
    ])
  })

  it.each(['random', 'external', 'op-service-account', 'github-pat'])('refuses the key on a %s secret, whatever its value', (type) => {
    const opServiceAccount = type === 'op-service-account'
      ? { accountName: 'ci', vault: 'My Vault', permissions: 'read_items', expiresIn: '90d' }
      : undefined
    for (const secretStorage of ['sha256', 'plaintext', 'md5']) {
      expect(checkSecret({ type, github: undefined, opServiceAccount, secretStorage })).toEqual([
        'secret "session-secret": secretStorage is only for a secret of type idp-client',
      ])
    }
  })

  describe('byteLength with sha256', () => {
    it.each([16, 24, 32, 64])('accepts %i', (byteLength) => {
      expect(checkIdpClient({ secretStorage: 'sha256', byteLength })).toEqual([])
    })

    // The rule of every secret, reported once: an unsalted hash of a short value can be searched.
    it.each([15, 8, 1, 0])('refuses %i, as without the key and with plaintext', (byteLength) => {
      const refused = [`secret "web-client-secret": byteLength ${byteLength} must be a whole number of 16 or more; leave it out for 32`]
      expect(checkIdpClient({ secretStorage: 'sha256', byteLength })).toEqual(refused)
      expect(checkIdpClient({ secretStorage: 'plaintext', byteLength })).toEqual(refused)
      expect(checkIdpClient({ byteLength })).toEqual(refused)
    })

    it('refuses a byteLength that is not a number, which no storage mode lets through', () => {
      expect(checkIdpClient({ secretStorage: 'sha256', byteLength: '8' })).toEqual([
        'secret "web-client-secret": byteLength "8" must be a whole number of 16 or more; leave it out for 32',
      ])
    })
  })
})
