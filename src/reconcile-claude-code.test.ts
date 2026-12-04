import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { reconcileClaudeCode } from './reconcile-claude-code.js'
import type { SecretRotationConfig } from './types.js'

// chmodSync can be made to fail for one test; otherwise it is the real one.
const fsFault = vi.hoisted(() => ({ chmodFails: false }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    chmodSync: (...args: Parameters<typeof actual.chmodSync>) => {
      if (fsFault.chmodFails) throw new Error('EPERM: operation not permitted, chmod')
      return actual.chmodSync(...args)
    },
  }
})

const VALUE = 'placeholder-value-1'

function makeSecret(overrides: Partial<SecretRotationConfig> = {}): SecretRotationConfig {
  return {
    name: 'api-key',
    type: 'external',
    onePassword: { itemId: 'API key', field: 'credential' },
    claudeCode: [{ mcpServer: 'my-server', envVar: 'API_KEY' }],
    environments: ['production'],
    ...overrides,
  }
}

function mode(path: string): number {
  return statSync(path).mode & 0o777
}

describe('reconcileClaudeCode', () => {
  let dir: string
  /**
   * Stands in for ~/.claude.json. Every call but one is given this path, and
   * HOME points at the same temporary directory, so the real file is never
   * opened either way.
   */
  let claudeJson: string

  /** Write the stand-in file group- and world-readable, as an editor or another tool might leave it. */
  function seed(data: unknown): void {
    writeFileSync(claudeJson, JSON.stringify(data), 'utf-8')
    chmodSync(claudeJson, 0o644)
  }

  function read(): Record<string, any> {
    return JSON.parse(readFileSync(claudeJson, 'utf-8'))
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'em-claude-json-'))
    claudeJson = join(dir, '.claude.json')
    vi.stubEnv('HOME', dir)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fsFault.chmodFails = false
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  it('sets the env var of a top-level MCP server and leaves the file owner-only', async () => {
    seed({ mcpServers: { 'my-server': { command: 'npx', env: { API_KEY: 'old', OTHER: 'kept' } } } })
    expect(mode(claudeJson)).toBe(0o644)

    const results = await reconcileClaudeCode([makeSecret()], 'production', async () => VALUE, claudeJson)

    expect(results).toEqual([{ mcpServer: 'my-server', target: 'env.API_KEY', status: 'updated' }])
    expect(read().mcpServers['my-server']).toEqual({ command: 'npx', env: { API_KEY: VALUE, OTHER: 'kept' } })
    expect(mode(claudeJson)).toBe(0o600)
  })

  it('writes ~/.claude.json, and names it that way, when no path is given', async () => {
    // Stop here, before the call, if HOME did not take: the real file must not be opened.
    expect(homedir()).toBe(dir)
    seed({ mcpServers: { 'my-server': {} } })
    const secret = makeSecret({
      claudeCode: [
        { mcpServer: 'my-server', envVar: 'API_KEY' },
        { mcpServer: 'missing-server', envVar: 'API_KEY' },
      ],
    })

    const results = await reconcileClaudeCode([secret], 'production', async () => VALUE)

    expect(results[0]).toEqual({ mcpServer: 'my-server', target: 'env.API_KEY', status: 'updated' })
    expect(results[1].error).toContain('MCP server "missing-server" not found in ~/.claude.json')
    expect(read().mcpServers['my-server'].env).toEqual({ API_KEY: VALUE })
    expect(mode(claudeJson)).toBe(0o600)
  })

  it('creates the env block when the server has none', async () => {
    seed({ mcpServers: { 'my-server': { command: 'npx' } } })

    const results = await reconcileClaudeCode([makeSecret()], 'production', async () => VALUE, claudeJson)

    expect(results[0].status).toBe('updated')
    expect(read().mcpServers['my-server'].env).toEqual({ API_KEY: VALUE })
  })

  it('sets a header, with headerPrefix in front of the value', async () => {
    seed({ mcpServers: { 'my-server': { type: 'http', url: 'https://mcp.example.com' } } })
    const secret = makeSecret({
      claudeCode: [{ mcpServer: 'my-server', header: 'Authorization', headerPrefix: 'Bearer ' }],
    })

    const results = await reconcileClaudeCode([secret], 'production', async () => VALUE, claudeJson)

    expect(results).toEqual([{ mcpServer: 'my-server', target: 'headers.Authorization', status: 'updated' }])
    expect(read().mcpServers['my-server'].headers).toEqual({ Authorization: `Bearer ${VALUE}` })
    expect(mode(claudeJson)).toBe(0o600)
  })

  it('sets a header to the bare value without headerPrefix', async () => {
    seed({ mcpServers: { 'my-server': { headers: { 'X-Api-Key': 'old' } } } })
    const secret = makeSecret({ claudeCode: [{ mcpServer: 'my-server', header: 'X-Api-Key' }] })

    await reconcileClaudeCode([secret], 'production', async () => VALUE, claudeJson)

    expect(read().mcpServers['my-server'].headers).toEqual({ 'X-Api-Key': VALUE })
  })

  it('uses envVar when a mapping names both envVar and header', async () => {
    seed({ mcpServers: { 'my-server': {} } })
    const secret = makeSecret({ claudeCode: [{ mcpServer: 'my-server', envVar: 'API_KEY', header: 'Authorization' }] })

    const results = await reconcileClaudeCode([secret], 'production', async () => VALUE, claudeJson)

    expect(results).toEqual([{ mcpServer: 'my-server', target: 'env.API_KEY', status: 'updated' }])
    expect(read().mcpServers['my-server']).toEqual({ env: { API_KEY: VALUE } })
  })

  it('finds a server defined under a project', async () => {
    seed({ projects: { '/work/my-app': { mcpServers: { 'my-server': { env: {} } }, other: true } } })

    const results = await reconcileClaudeCode([makeSecret()], 'production', async () => VALUE, claudeJson)

    expect(results[0].status).toBe('updated')
    expect(read().projects['/work/my-app']).toEqual({ mcpServers: { 'my-server': { env: { API_KEY: VALUE } } }, other: true })
    expect(mode(claudeJson)).toBe(0o600)
  })

  it('updates the top-level server only when a project defines one of the same name', async () => {
    seed({
      mcpServers: { 'my-server': { env: { API_KEY: 'old' } } },
      projects: { '/work/my-app': { mcpServers: { 'my-server': { env: { API_KEY: 'old' } } } } },
    })

    await reconcileClaudeCode([makeSecret()], 'production', async () => VALUE, claudeJson)

    const after = read()
    expect(after.mcpServers['my-server'].env.API_KEY).toBe(VALUE)
    expect(after.projects['/work/my-app'].mcpServers['my-server'].env.API_KEY).toBe('old')
  })

  it('keeps everything else in the file', async () => {
    seed({
      numStartups: 7,
      mcpServers: { 'my-server': { env: {} }, untouched: { env: { TOKEN: 'keep-me' } } },
      projects: { '/work/my-app': { history: ['a'] } },
    })

    await reconcileClaudeCode([makeSecret()], 'production', async () => VALUE, claudeJson)

    expect(read()).toEqual({
      numStartups: 7,
      mcpServers: { 'my-server': { env: { API_KEY: VALUE } }, untouched: { env: { TOKEN: 'keep-me' } } },
      projects: { '/work/my-app': { history: ['a'] } },
    })
  })

  it('does not rewrite the file, or change its mode, when every value is already there', async () => {
    seed({ mcpServers: { 'my-server': { env: { API_KEY: VALUE }, headers: { Authorization: `Bearer ${VALUE}` } } } })
    const before = readFileSync(claudeJson, 'utf-8')
    const secret = makeSecret({
      claudeCode: [
        { mcpServer: 'my-server', envVar: 'API_KEY' },
        { mcpServer: 'my-server', header: 'Authorization', headerPrefix: 'Bearer ' },
      ],
    })

    const results = await reconcileClaudeCode([secret], 'production', async () => VALUE, claudeJson)

    expect(results).toEqual([
      { mcpServer: 'my-server', target: 'env.API_KEY', status: 'ok' },
      { mcpServer: 'my-server', target: 'headers.Authorization', status: 'ok' },
    ])
    expect(readFileSync(claudeJson, 'utf-8')).toBe(before)
    expect(mode(claudeJson)).toBe(0o644)
  })

  it('reads each secret once, by the item and field of its entry, and writes every mapping', async () => {
    seed({ mcpServers: { one: {}, two: {} } })
    const readSecret = vi.fn(async (_itemId: string, field: string) => `value-of-${field}`)
    const secrets = [
      makeSecret({
        claudeCode: [
          { mcpServer: 'one', envVar: 'API_KEY' },
          { mcpServer: 'two', header: 'Authorization', headerPrefix: 'Bearer ' },
        ],
      }),
      makeSecret({
        name: 'other-key',
        onePassword: { itemId: 'Other key', field: 'token' },
        claudeCode: [{ mcpServer: 'two', envVar: 'OTHER_TOKEN' }],
      }),
    ]

    const results = await reconcileClaudeCode(secrets, 'production', readSecret, claudeJson)

    expect(readSecret.mock.calls).toEqual([['API key', 'credential'], ['Other key', 'token']])
    expect(results.map(r => r.status)).toEqual(['updated', 'updated', 'updated'])
    expect(read().mcpServers).toEqual({
      one: { env: { API_KEY: 'value-of-credential' } },
      two: { headers: { Authorization: 'Bearer value-of-credential' }, env: { OTHER_TOKEN: 'value-of-token' } },
    })
  })

  it('skips entries of another environment, without a 1Password item or without mappings, and never opens the file', async () => {
    const readSecret = vi.fn(async () => VALUE)
    const secrets = [
      makeSecret({ environments: ['preview'] }),
      makeSecret({ onePassword: undefined }),
      makeSecret({ claudeCode: undefined }),
      makeSecret({ claudeCode: [] }),
    ]

    // The file does not exist: opening it would be reported as an error.
    const results = await reconcileClaudeCode(secrets, 'production', readSecret, claudeJson)

    expect(results).toEqual([])
    expect(readSecret).not.toHaveBeenCalled()
    expect(existsSync(claudeJson)).toBe(false)
  })

  it('reports a server that is not in the file and still applies the other mappings', async () => {
    seed({ mcpServers: { 'my-server': {} } })
    const secret = makeSecret({
      claudeCode: [
        { mcpServer: 'missing-server', envVar: 'API_KEY' },
        { mcpServer: 'my-server', envVar: 'API_KEY' },
      ],
    })

    const results = await reconcileClaudeCode([secret], 'production', async () => VALUE, claudeJson)

    expect(results[0]).toMatchObject({ mcpServer: 'missing-server', target: 'API_KEY', status: 'error' })
    expect(results[0].error).toContain('MCP server "missing-server" not found')
    expect(results[1]).toEqual({ mcpServer: 'my-server', target: 'env.API_KEY', status: 'updated' })
    expect(read().mcpServers).toEqual({ 'my-server': { env: { API_KEY: VALUE } } })
    expect(mode(claudeJson)).toBe(0o600)
  })

  it.each(['__proto__', 'constructor', 'toString'])('reports the server name %j as not in the file, and sets nothing on a shared object', async (name) => {
    seed({ mcpServers: { 'my-server': {} }, projects: { '/repo': { mcpServers: {} } } })
    const before = readFileSync(claudeJson, 'utf-8')
    const secret = makeSecret({ claudeCode: [{ mcpServer: name, envVar: 'API_KEY' }] })

    const results = await reconcileClaudeCode([secret], 'production', async () => VALUE, claudeJson)

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ mcpServer: name, target: 'API_KEY', status: 'error' })
    expect(results[0].error).toContain(`MCP server "${name}" not found`)
    expect(({} as Record<string, unknown>).env).toBeUndefined()
    expect((Object as unknown as Record<string, unknown>).env).toBeUndefined()
    expect(readFileSync(claudeJson, 'utf-8')).toBe(before)
    expect(mode(claudeJson)).toBe(0o644)
  })

  it('finds a server the file itself names __proto__', async () => {
    writeFileSync(claudeJson, '{ "mcpServers": { "__proto__": { "env": {} } } }', 'utf-8')

    const results = await reconcileClaudeCode(
      [makeSecret({ claudeCode: [{ mcpServer: '__proto__', envVar: 'API_KEY' }] })], 'production', async () => VALUE, claudeJson,
    )

    expect(results).toEqual([{ mcpServer: '__proto__', target: 'env.API_KEY', status: 'updated' }])
    expect(({} as Record<string, unknown>).env).toBeUndefined()
  })

  it('reports a mapping that names neither envVar nor header and writes nothing', async () => {
    seed({ mcpServers: { 'my-server': {} } })
    const before = readFileSync(claudeJson, 'utf-8')
    const secret = makeSecret({ claudeCode: [{ mcpServer: 'my-server' }] })

    const results = await reconcileClaudeCode([secret], 'production', async () => VALUE, claudeJson)

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ mcpServer: 'my-server', target: 'unknown', status: 'error' })
    expect(results[0].error).toContain('must specify envVar or header')
    expect(readFileSync(claudeJson, 'utf-8')).toBe(before)
    expect(mode(claudeJson)).toBe(0o644)
  })

  it('reports a failed 1Password read on each mapping of that entry and goes on with the others', async () => {
    seed({ mcpServers: { 'my-server': {} } })
    const readSecret = vi.fn(async (itemId: string) => {
      if (itemId === 'API key') throw new Error('item not found')
      return VALUE
    })
    const secrets = [
      makeSecret({
        claudeCode: [
          { mcpServer: 'my-server', envVar: 'API_KEY' },
          { mcpServer: 'my-server', header: 'Authorization' },
        ],
      }),
      makeSecret({
        name: 'other-key',
        onePassword: { itemId: 'Other key', field: 'token' },
        claudeCode: [{ mcpServer: 'my-server', envVar: 'OTHER_TOKEN' }],
      }),
    ]

    const results = await reconcileClaudeCode(secrets, 'production', readSecret, claudeJson)

    expect(results).toHaveLength(3)
    expect(results[0]).toMatchObject({ mcpServer: 'my-server', target: 'API_KEY', status: 'error' })
    expect(results[0].error).toContain('failed to resolve 1Password value')
    expect(results[0].error).toContain('item not found')
    expect(results[1]).toMatchObject({ mcpServer: 'my-server', target: 'Authorization', status: 'error' })
    expect(results[2]).toEqual({ mcpServer: 'my-server', target: 'env.OTHER_TOKEN', status: 'updated' })
    expect(read().mcpServers['my-server']).toEqual({ env: { OTHER_TOKEN: VALUE } })
  })

  it('reports a missing file on every mapping and does not create it', async () => {
    const secret = makeSecret({
      claudeCode: [
        { mcpServer: 'my-server', envVar: 'API_KEY' },
        { mcpServer: 'my-server', header: 'Authorization' },
      ],
    })

    const results = await reconcileClaudeCode([secret], 'production', async () => VALUE, claudeJson)

    expect(results.map(r => r.status)).toEqual(['error', 'error'])
    expect(results[0].error).toContain(`failed to read ${claudeJson}`)
    expect(results[0].error).toContain('ENOENT')
    expect(existsSync(claudeJson)).toBe(false)
  })

  it('reports a file that is not JSON and leaves it as it was', async () => {
    writeFileSync(claudeJson, '{ not json', 'utf-8')
    chmodSync(claudeJson, 0o644)

    const results = await reconcileClaudeCode([makeSecret()], 'production', async () => VALUE, claudeJson)

    expect(results).toHaveLength(1)
    expect(results[0].status).toBe('error')
    expect(results[0].error).toContain(`failed to read ${claudeJson}`)
    expect(readFileSync(claudeJson, 'utf-8')).toBe('{ not json')
    expect(mode(claudeJson)).toBe(0o644)
  })

  it('still reports the update, with a warning, when the mode cannot be set', async () => {
    seed({ mcpServers: { 'my-server': {} } })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fsFault.chmodFails = true

    const results = await reconcileClaudeCode([makeSecret()], 'production', async () => VALUE, claudeJson)

    expect(results).toEqual([{ mcpServer: 'my-server', target: 'env.API_KEY', status: 'updated' }])
    expect(read().mcpServers['my-server'].env).toEqual({ API_KEY: VALUE })
    expect(warn).toHaveBeenCalledTimes(1)
    const message = String(warn.mock.calls[0][0])
    expect(message).toContain('0600')
    expect(message).toContain(claudeJson)
    expect(message).not.toContain(VALUE)
  })

  it('never puts a secret value in a result', async () => {
    seed({ mcpServers: { 'my-server': {} } })
    const secret = makeSecret({
      claudeCode: [
        { mcpServer: 'my-server', envVar: 'API_KEY' },
        { mcpServer: 'missing-server', envVar: 'API_KEY' },
        { mcpServer: 'my-server' },
      ],
    })

    const results = await reconcileClaudeCode([secret], 'production', async () => VALUE, claudeJson)

    expect(JSON.stringify(results)).not.toContain(VALUE)
  })
})
