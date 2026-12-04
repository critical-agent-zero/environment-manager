import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { loadManifest, loadRotationConfig, readRotationConfig } from './manifest.js'

vi.mock('node:fs', () => ({
  readFileSync: vi.fn(),
}))

const mockedReadFile = vi.mocked(readFileSync)

describe('loadManifest', () => {
  it('parses a valid manifest YAML', () => {
    mockedReadFile.mockReturnValue(`
shared:
  JWT_SECRET: "op://Vault/item/field"
  COOKIE_DOMAIN: ".example.com"
projects:
  web:
    APP_URL: "https://app.example.com"
  api:
    DB_URL: "op://Vault/db/url"
`)
    const result = loadManifest('/root', 'server-prod')
    expect(result.shared).toEqual({
      JWT_SECRET: 'op://Vault/item/field',
      COOKIE_DOMAIN: '.example.com',
    })
    expect(result.projects['web']).toEqual({
      APP_URL: 'https://app.example.com',
    })
    expect(result.projects['api']).toEqual({
      DB_URL: 'op://Vault/db/url',
    })
    expect(mockedReadFile).toHaveBeenCalledWith(
      '/root/.environment-manager/server-prod.manifest.yaml',
      'utf-8',
    )
  })

  it('defaults to empty shared and projects when omitted', () => {
    mockedReadFile.mockReturnValue('{}')
    const result = loadManifest('/root', 'server-staging')
    expect(result.shared).toEqual({})
    expect(result.projects).toEqual({})
  })
})

describe('loadRotationConfig', () => {
  it('parses rotation.yaml', () => {
    mockedReadFile.mockReturnValue(`
databases:
  - name: auth
    neon:
      projectId: "proj-1"
      productionBranchId: "br-prod"
      previewBranchId: "br-prev"
      roleName: "owner"
    onePassword:
      itemId: "item-1"
      field: "db_url"
secrets:
  - name: session-secret
    type: random
    byteLength: 32
    environments: [production]
`)
    const result = loadRotationConfig('/root')
    expect(result.databases).toHaveLength(1)
    expect(result.databases[0].name).toBe('auth')
    expect(result.databases[0].neon.projectId).toBe('proj-1')
    expect(result.secrets).toHaveLength(1)
    expect(result.secrets[0].type).toBe('random')
  })

  it('defaults to empty arrays when omitted', () => {
    mockedReadFile.mockReturnValue('{}')
    const result = loadRotationConfig('/root')
    expect(result.databases).toEqual([])
    expect(result.secrets).toEqual([])
  })

  it('passes fingerprintKey through as it is written, and leaves it out when the file has none', () => {
    mockedReadFile.mockReturnValue('fingerprintKey: "op://My Vault/environment-manager/fingerprint_key"\n')
    expect(loadRotationConfig('/root').fingerprintKey).toBe('op://My Vault/environment-manager/fingerprint_key')

    // A key with nothing after it is kept, for validation to refuse: it is not the same as no key.
    mockedReadFile.mockReturnValue('fingerprintKey:\nsecrets: []\n')
    expect(loadRotationConfig('/root').fingerprintKey).toBeNull()

    mockedReadFile.mockReturnValue('secrets: []\n')
    expect(loadRotationConfig('/root').fingerprintKey).toBeUndefined()
  })

  it('loads an empty file as an empty config', () => {
    mockedReadFile.mockReturnValue('# nothing yet\n')
    expect(loadRotationConfig('/root')).toEqual({ vault: undefined, toolEnv: undefined, databases: [], secrets: [] })
  })

  it.each([
    ['a list', '- name: session-secret\n  type: random\n'],
    ['a bare value', 'session-secret\n'],
  ])('refuses a file that is %s, not a mapping', (_what, yaml) => {
    mockedReadFile.mockReturnValue(yaml)
    expect(() => loadRotationConfig('/root')).toThrow(
      '.environment-manager/rotation.yaml must be a mapping with the keys vault, toolEnv, fingerprintKey, databases and secrets',
    )
  })
})

describe('readRotationConfig', () => {
  it('returns the bytes of .environment-manager/rotation.yaml as they are, from one read', () => {
    // A byte order mark, a CRLF line end and a byte that is not UTF-8: nothing is decoded or rewritten.
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('secrets: []\r\n# caf'), Buffer.from([0xe9, 0x0a])])
    mockedReadFile.mockClear()
    mockedReadFile.mockReturnValue(bytes)

    expect(readRotationConfig('/root').equals(bytes)).toBe(true)
    expect(mockedReadFile).toHaveBeenCalledTimes(1)
    expect(mockedReadFile).toHaveBeenCalledWith('/root/.environment-manager/rotation.yaml')
  })

  it('is what loadRotationConfig parses', () => {
    mockedReadFile.mockReturnValue(Buffer.from('secrets:\n  - name: session-secret\n'))
    expect(loadRotationConfig('/root').secrets).toEqual([{ name: 'session-secret' }])
  })

  it('says where the file should be when it is not there', () => {
    mockedReadFile.mockImplementation(() => {
      throw Object.assign(new Error('no such file'), { code: 'ENOENT' })
    })
    expect(() => readRotationConfig('/root')).toThrow('No .environment-manager/rotation.yaml in /root. Run from the repository root')
    mockedReadFile.mockReset()
  })
})

describe('loadManifest with annotated values', () => {
  it('resolves object-form values to plain strings', () => {
    mockedReadFile.mockReturnValue(`
shared:
  JWT_SECRET: "op://Vault/item/field"
projects:
  web:
    WEB_URL: "https://web.example.com"
    USER_DATABASE_URL:
      value: "op://Vault/db/url"
      from: user-service
`)
    const result = loadManifest('/root', 'server-staging')
    expect(result.shared).toEqual({ JWT_SECRET: 'op://Vault/item/field' })
    expect(result.projects['web']).toEqual({
      WEB_URL: 'https://web.example.com',
      USER_DATABASE_URL: 'op://Vault/db/url',
    })
  })

  it('handles mixed plain and annotated values in shared', () => {
    mockedReadFile.mockReturnValue(`
shared:
  PLAIN: "plain-value"
  ANNOTATED:
    value: "annotated-value"
    from: some-service
projects: {}
`)
    const result = loadManifest('/root', 'server-staging')
    expect(result.shared).toEqual({
      PLAIN: 'plain-value',
      ANNOTATED: 'annotated-value',
    })
  })
})
