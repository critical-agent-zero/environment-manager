import { describe, it, expect, vi } from 'vitest'
import { resolveToolEnv, TOOL_ENV_NAMES } from './resolve-tool-env.js'
import type { SecretStore } from './types.js'

function mockSecretStore(resolveMap: Record<string, string> = {}): SecretStore {
  return {
    canResolve: (v: string) => v.startsWith('op://'),
    resolve: vi.fn(async (uri: string) => {
      const val = resolveMap[uri]
      if (val === undefined) throw new Error(`not found: ${uri}`)
      return val
    }),
    write: vi.fn(),
  }
}

const NEON_REF = 'op://My Vault/Neon/credential'
const GITHUB_REF = 'op://My Vault/GitHub/token'

describe('resolveToolEnv', () => {
  it('accepts the two credentials the tool reads from the environment', () => {
    expect([...TOOL_ENV_NAMES]).toEqual(['NEON_API_KEY', 'GITHUB_TOKEN'])
  })

  it('returns the resolved op:// values', async () => {
    const store = mockSecretStore({ [NEON_REF]: 'neon-key', [GITHUB_REF]: 'github-token' })
    const credentials = await resolveToolEnv({ NEON_API_KEY: NEON_REF, GITHUB_TOKEN: GITHUB_REF }, store, {})
    expect(credentials).toEqual({ NEON_API_KEY: 'neon-key', GITHUB_TOKEN: 'github-token' })
    expect(store.resolve).toHaveBeenCalledWith(NEON_REF)
    expect(store.resolve).toHaveBeenCalledWith(GITHUB_REF)
  })

  it('adds nothing to process.env', async () => {
    const before = { ...process.env }
    const hadNeon = 'NEON_API_KEY' in process.env
    const hadGitHub = 'GITHUB_TOKEN' in process.env
    const store = mockSecretStore({ [NEON_REF]: 'neon-key', [GITHUB_REF]: 'github-token' })

    // Read against an empty environment, so both values are resolved whatever this process has set.
    await resolveToolEnv({ NEON_API_KEY: NEON_REF, GITHUB_TOKEN: GITHUB_REF }, store, {})
    // And against the real one, as the CLI calls it.
    await resolveToolEnv({ NEON_API_KEY: NEON_REF, GITHUB_TOKEN: GITHUB_REF }, store)

    expect(process.env).toEqual(before)
    expect('NEON_API_KEY' in process.env).toBe(hadNeon)
    expect('GITHUB_TOKEN' in process.env).toBe(hadGitHub)
    expect(Object.values(process.env)).not.toContain('neon-key')
    expect(Object.values(process.env)).not.toContain('github-token')
  })

  it('does not change the environment it is given', async () => {
    const env = { GITHUB_TOKEN: 'from-env', PATH: '/usr/bin' }
    await resolveToolEnv({ NEON_API_KEY: NEON_REF, GITHUB_TOKEN: GITHUB_REF }, mockSecretStore({ [NEON_REF]: 'neon-key' }), env)
    expect(env).toEqual({ GITHUB_TOKEN: 'from-env', PATH: '/usr/bin' })
  })

  it('a variable in the environment wins, and its reference is never read', async () => {
    const store = mockSecretStore({ [NEON_REF]: 'neon-from-1password', [GITHUB_REF]: 'github-from-1password' })
    const credentials = await resolveToolEnv(
      { NEON_API_KEY: NEON_REF, GITHUB_TOKEN: GITHUB_REF },
      store,
      { NEON_API_KEY: 'neon-from-env' },
    )
    expect(credentials).toEqual({ NEON_API_KEY: 'neon-from-env', GITHUB_TOKEN: 'github-from-1password' })
    expect(store.resolve).toHaveBeenCalledTimes(1)
    expect(store.resolve).toHaveBeenCalledWith(GITHUB_REF)
  })

  it('reads the environment by default', async () => {
    vi.stubEnv('NEON_API_KEY', 'neon-from-env')
    vi.stubEnv('GITHUB_TOKEN', '')
    try {
      const store = mockSecretStore({ [NEON_REF]: 'neon-from-1password', [GITHUB_REF]: 'github-from-1password' })
      const credentials = await resolveToolEnv({ NEON_API_KEY: NEON_REF, GITHUB_TOKEN: GITHUB_REF }, store)
      // An empty variable counts as not set.
      expect(credentials).toEqual({ NEON_API_KEY: 'neon-from-env', GITHUB_TOKEN: 'github-from-1password' })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('returns what the environment has when there is no toolEnv', async () => {
    const store = mockSecretStore()
    expect(await resolveToolEnv(undefined, store, { GITHUB_TOKEN: 'from-env', PATH: '/usr/bin' })).toEqual({ GITHUB_TOKEN: 'from-env' })
    expect(await resolveToolEnv(undefined, store, {})).toEqual({})
    expect(store.resolve).not.toHaveBeenCalled()
  })

  it('returns only the accepted names from the environment', async () => {
    const env = { NEON_API_KEY: 'neon-from-env', OP_SERVICE_ACCOUNT_TOKEN: 'ops_token', EM_STATE_FILE: '/tmp/state.json' }
    expect(await resolveToolEnv({}, mockSecretStore(), env)).toEqual({ NEON_API_KEY: 'neon-from-env' })
  })

  it('leaves out a credential that resolves to nothing, so the caller sees it as missing', async () => {
    const store = mockSecretStore({ [GITHUB_REF]: '' })
    expect(await resolveToolEnv({ GITHUB_TOKEN: GITHUB_REF }, store, {})).toEqual({})
  })

  it('passes a value the store cannot resolve through as it is', async () => {
    const store = mockSecretStore()
    expect(await resolveToolEnv({ NEON_API_KEY: 'plain-value' }, store, {})).toEqual({ NEON_API_KEY: 'plain-value' })
    expect(store.resolve).not.toHaveBeenCalled()
  })

  it('throws with a helpful message when op resolution fails', async () => {
    const store = mockSecretStore({})
    await expect(resolveToolEnv({ NEON_API_KEY: 'op://My Vault/missing/field' }, store, {})).rejects.toThrow(
      /Failed to resolve toolEnv\.NEON_API_KEY: not found: .*\nHint: Run `op signin` or set NEON_API_KEY in your environment\./,
    )
  })

  it('throws for a name it does not accept, without reading the reference, for a caller that skipped validation', async () => {
    const store = mockSecretStore({ 'op://My Vault/item/field': 'value' })
    await expect(resolveToolEnv({ EM_STATE_FILE: 'op://My Vault/item/field' }, store, {})).rejects.toThrow(
      'toolEnv "EM_STATE_FILE": toolEnv accepts only NEON_API_KEY and GITHUB_TOKEN',
    )
    expect(store.resolve).not.toHaveBeenCalled()
  })
})
