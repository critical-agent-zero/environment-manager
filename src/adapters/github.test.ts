import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Mock libsodium-wrappers (loaded via createRequire in the implementation)
const mockSodium = {
  ready: Promise.resolve(),
  base64_variants: { ORIGINAL: 1 },
  from_base64: vi.fn((_key: string) => new Uint8Array(32)),
  from_string: vi.fn((value: string) => new TextEncoder().encode(value)),
  crypto_box_seal: vi.fn((_msg: Uint8Array, _publicKey: Uint8Array) => new Uint8Array(48)),
  to_base64: vi.fn((_encrypted: Uint8Array) => 'base64-encrypted-value'),
}

vi.mock('node:module', () => ({
  createRequire: () => (id: string) => {
    if (id === 'libsodium-wrappers') return mockSodium
    throw new Error(`Unexpected require: ${id}`)
  },
}))

// Dynamic import after mocks are set up
const { GitHubCISecretStore } = await import('./github.js')

function okJson(body: unknown) {
  return { ok: true, status: 200, json: async () => body }
}

function errJson(status: number, message: string) {
  return { ok: false, status, json: async () => ({ message }) }
}

describe('GitHubCISecretStore', () => {
  let store: InstanceType<typeof GitHubCISecretStore>
  let mockFetch: ReturnType<typeof vi.fn>

  beforeEach(() => {
    mockFetch = vi.fn()
    vi.stubGlobal('fetch', mockFetch)
    store = new GitHubCISecretStore('gh-token')
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('upsertSecret', () => {
    it('fetches public key then upserts encrypted secret', async () => {
      // First call: GET public-key
      mockFetch.mockResolvedValueOnce(okJson({
        key: 'base64-public-key',
        key_id: 'key-id-123',
      }))
      // Second call: PUT secret
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({}),
      })

      await store.upsertSecret('my-org', 'my-repo', 'MY_SECRET', 'secret-value')

      expect(mockFetch).toHaveBeenCalledTimes(2)

      // Check GET public-key call
      expect(mockFetch).toHaveBeenNthCalledWith(1,
        'https://api.github.com/repos/my-org/my-repo/actions/secrets/public-key',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            Authorization: 'Bearer gh-token',
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
          }),
        }),
      )

      // Check PUT secret call
      expect(mockFetch).toHaveBeenNthCalledWith(2,
        'https://api.github.com/repos/my-org/my-repo/actions/secrets/MY_SECRET',
        expect.objectContaining({
          method: 'PUT',
          headers: expect.objectContaining({
            Authorization: 'Bearer gh-token',
          }),
          body: JSON.stringify({
            encrypted_value: 'base64-encrypted-value',
            key_id: 'key-id-123',
          }),
        }),
      )

      // Verify sodium was called correctly
      expect(mockSodium.from_base64).toHaveBeenCalledWith(
        'base64-public-key',
        mockSodium.base64_variants.ORIGINAL,
      )
      expect(mockSodium.from_string).toHaveBeenCalledWith('secret-value')
      expect(mockSodium.crypto_box_seal).toHaveBeenCalled()
      expect(mockSodium.to_base64).toHaveBeenCalled()
    })

    it('throws on API error', async () => {
      mockFetch.mockResolvedValueOnce(errJson(403, 'Bad credentials'))

      await expect(
        store.upsertSecret('my-org', 'my-repo', 'MY_SECRET', 'secret-value'),
      ).rejects.toThrow('GitHub API 403: Bad credentials')
    })
  })

  describe('upsertFingerprint', () => {
    it('updates existing variable via PATCH', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 204,
        json: async () => ({}),
      })

      await store.upsertFingerprint('my-org', 'my-repo', 'MY_SECRET', 'fp:abc123def456')

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/my-org/my-repo/actions/variables/MY_SECRET__FINGERPRINT',
        expect.objectContaining({
          method: 'PATCH',
          headers: expect.objectContaining({
            Authorization: 'Bearer gh-token',
          }),
          body: JSON.stringify({ value: 'fp:abc123def456' }),
        }),
      )
    })

    it('creates new variable via POST when PATCH returns 404', async () => {
      // PATCH returns 404
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ message: 'Not Found' }),
      })
      // POST succeeds
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({}),
      })

      await store.upsertFingerprint('my-org', 'my-repo', 'MY_SECRET', 'fp:abc123def456')

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(mockFetch).toHaveBeenNthCalledWith(2,
        'https://api.github.com/repos/my-org/my-repo/actions/variables',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            name: 'MY_SECRET__FINGERPRINT',
            value: 'fp:abc123def456',
          }),
        }),
      )
    })

    it('throws on non-404 PATCH error', async () => {
      mockFetch.mockResolvedValueOnce(errJson(403, 'Bad credentials'))

      await expect(
        store.upsertFingerprint('my-org', 'my-repo', 'MY_SECRET', 'fp:abc123'),
      ).rejects.toThrow('GitHub API 403: Bad credentials')
    })
  })

  describe('getFingerprint', () => {
    it('returns variable value when it exists', async () => {
      mockFetch.mockResolvedValueOnce(okJson({
        name: 'MY_SECRET__FINGERPRINT',
        value: 'fp:abc123def456',
      }))

      const result = await store.getFingerprint('my-org', 'my-repo', 'MY_SECRET')

      expect(result).toBe('fp:abc123def456')
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/my-org/my-repo/actions/variables/MY_SECRET__FINGERPRINT',
        expect.objectContaining({ method: 'GET' }),
      )
    })

    it('returns null when variable does not exist (404)', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ message: 'Not Found' }),
      })

      const result = await store.getFingerprint('my-org', 'my-repo', 'MY_SECRET')

      expect(result).toBeNull()
    })

    it('throws on non-404 error', async () => {
      mockFetch.mockResolvedValueOnce(errJson(500, 'Internal Server Error'))

      await expect(
        store.getFingerprint('my-org', 'my-repo', 'MY_SECRET'),
      ).rejects.toThrow('GitHub API 500: Internal Server Error')
    })
  })

  describe('environment secrets (githubEnvironment)', () => {
    const ENV_URL = 'https://api.github.com/repos/my-org/my-app/environments/production-deploy'

    it('checks the environment once, then writes the secret through its own public key and endpoint', async () => {
      mockFetch.mockResolvedValueOnce(okJson({ name: 'production-deploy' }))
      mockFetch.mockResolvedValueOnce(okJson({ key: 'env-public-key', key_id: 'env-key-id' }))
      mockFetch.mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({}) })

      await store.upsertSecret('my-org', 'my-app', 'STORAGE_KEY', 'secret-value', 'production-deploy')

      expect(mockFetch.mock.calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
        `GET ${ENV_URL}`,
        `GET ${ENV_URL}/secrets/public-key`,
        `PUT ${ENV_URL}/secrets/STORAGE_KEY`,
      ])
      expect(mockFetch.mock.calls[2][1].body).toBe(JSON.stringify({ encrypted_value: 'base64-encrypted-value', key_id: 'env-key-id' }))
      expect(mockSodium.from_base64).toHaveBeenCalledWith('env-public-key', mockSodium.base64_variants.ORIGINAL)
    })

    it('keeps the fingerprint in a variable of the same environment, never a repository variable', async () => {
      mockFetch.mockResolvedValueOnce(okJson({ name: 'production-deploy' }))
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ message: 'Not Found' }) })
      mockFetch.mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({}) })

      await store.upsertFingerprint('my-org', 'my-app', 'STORAGE_KEY', 'fp:abc', 'production-deploy')

      expect(mockFetch.mock.calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
        `GET ${ENV_URL}`,
        `PATCH ${ENV_URL}/variables/STORAGE_KEY__FINGERPRINT`,
        `POST ${ENV_URL}/variables`,
      ])
      expect(mockFetch.mock.calls[2][1].body).toBe(JSON.stringify({ name: 'STORAGE_KEY__FINGERPRINT', value: 'fp:abc' }))
      expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/actions/'))).toBe(false)
    })

    it('reads the fingerprint from the environment, and null when the variable is missing', async () => {
      mockFetch.mockResolvedValueOnce(okJson({ name: 'production-deploy' }))
      mockFetch.mockResolvedValueOnce(okJson({ name: 'STORAGE_KEY__FINGERPRINT', value: 'fp:env' }))
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ message: 'Not Found' }) })

      expect(await store.getFingerprint('my-org', 'my-app', 'STORAGE_KEY', 'production-deploy')).toBe('fp:env')
      expect(await store.getFingerprint('my-org', 'my-app', 'OTHER_KEY', 'production-deploy')).toBeNull()

      // The environment is looked up once per store.
      expect(mockFetch.mock.calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
        `GET ${ENV_URL}`,
        `GET ${ENV_URL}/variables/STORAGE_KEY__FINGERPRINT`,
        `GET ${ENV_URL}/variables/OTHER_KEY__FINGERPRINT`,
      ])
    })

    it('fails on a missing environment with an error naming it and the repository, and never creates it', async () => {
      mockFetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({ message: 'Not Found' }) })

      for (const call of [
        () => store.getFingerprint('my-org', 'my-app', 'STORAGE_KEY', 'production-deploy'),
        () => store.upsertSecret('my-org', 'my-app', 'STORAGE_KEY', 'v', 'production-deploy'),
        () => store.upsertFingerprint('my-org', 'my-app', 'STORAGE_KEY', 'fp:x', 'production-deploy'),
      ]) {
        await expect(call()).rejects.toThrow('GitHub environment "production-deploy" not found in my-org/my-app')
      }
      expect(mockFetch.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
    })

    it('names the environment and the repository when the token cannot read it', async () => {
      mockFetch.mockResolvedValueOnce(errJson(403, 'Resource not accessible by personal access token'))

      await expect(store.getFingerprint('my-org', 'my-app', 'STORAGE_KEY', 'production-deploy'))
        .rejects.toThrow('GitHub API 403 for environment "production-deploy" in my-org/my-app: Resource not accessible by personal access token')
    })

    it('encodes the environment name in the path', async () => {
      mockFetch.mockResolvedValueOnce(okJson({ name: 'prod deploy/eu' }))
      mockFetch.mockResolvedValueOnce(okJson({ value: 'fp:1' }))

      await store.getFingerprint('my-org', 'my-app', 'K', 'prod deploy/eu')

      expect(mockFetch.mock.calls[0][0]).toBe('https://api.github.com/repos/my-org/my-app/environments/prod%20deploy%2Feu')
    })

    it('looks an environment up per repository: one found in one repository says nothing about another', async () => {
      mockFetch.mockResolvedValueOnce(okJson({ name: 'production-deploy' }))
      mockFetch.mockResolvedValueOnce(okJson({ value: 'fp:1' }))
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ message: 'Not Found' }) })

      expect(await store.getFingerprint('my-org', 'my-app', 'K', 'production-deploy')).toBe('fp:1')
      await expect(store.getFingerprint('my-org', 'other-app', 'K', 'production-deploy'))
        .rejects.toThrow('GitHub environment "production-deploy" not found in my-org/other-app')
      expect(mockFetch.mock.calls[2][0]).toBe('https://api.github.com/repos/my-org/other-app/environments/production-deploy')
    })

    it('leaves the repository paths exactly as they were when no environment is named', async () => {
      mockFetch.mockResolvedValueOnce(okJson({ value: 'fp:repo' }))

      expect(await store.getFingerprint('my-org', 'my-app', 'STORAGE_KEY')).toBe('fp:repo')
      expect(mockFetch.mock.calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
        'GET https://api.github.com/repos/my-org/my-app/actions/variables/STORAGE_KEY__FINGERPRINT',
      ])
    })
  })
  describe('an identifier cannot leave its own path segment', () => {
    /** The path of every request made, split into segments. */
    const requestPaths = (): string[][] => mockFetch.mock.calls.map(([url]) => {
      const parsed = new URL(String(url))
      expect(parsed.origin).toBe('https://api.github.com')
      expect(parsed.search).toBe('')
      expect(parsed.hash).toBe('')
      return parsed.pathname.split('/').slice(1).map(decodeURIComponent)
    })

    // What a URL parser would act on: a separator, a parent directory, a query, a fragment.
    const HOSTILE = ['other-org/other-app', '../../other-org', 'x/../../y', 'x?per_page=1', 'x#y', '%2e%2e', '..%2f..']

    it.each(HOSTILE)('owner %j', async (owner) => {
      mockFetch.mockResolvedValueOnce(okJson({ value: 'fp:1' }))

      await store.getFingerprint(owner, 'my-app', 'K')

      expect(requestPaths()).toEqual([['repos', owner, 'my-app', 'actions', 'variables', 'K__FINGERPRINT']])
    })

    it.each(HOSTILE)('repo %j', async (repo) => {
      mockFetch.mockResolvedValueOnce({ ok: true, status: 204, json: async () => ({}) })

      await store.upsertFingerprint('my-org', repo, 'K', 'fp:1')

      expect(requestPaths()).toEqual([['repos', 'my-org', repo, 'actions', 'variables', 'K__FINGERPRINT']])
    })

    it.each(HOSTILE)('secretName %j, as a secret and as its fingerprint variable', async (secretName) => {
      mockFetch.mockResolvedValueOnce(okJson({ key: 'base64-public-key', key_id: 'key-id-123' }))
      mockFetch.mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({}) })
      mockFetch.mockResolvedValueOnce(okJson({ value: 'fp:1' }))

      await store.upsertSecret('my-org', 'my-app', secretName, 'secret-value')
      await store.getFingerprint('my-org', 'my-app', secretName)

      expect(requestPaths()).toEqual([
        ['repos', 'my-org', 'my-app', 'actions', 'secrets', 'public-key'],
        ['repos', 'my-org', 'my-app', 'actions', 'secrets', secretName],
        ['repos', 'my-org', 'my-app', 'actions', 'variables', `${secretName}__FINGERPRINT`],
      ])
    })

    it.each(HOSTILE)('githubEnvironment %j', async (environment) => {
      mockFetch.mockResolvedValueOnce(okJson({ name: environment }))
      mockFetch.mockResolvedValueOnce(okJson({ value: 'fp:1' }))

      await store.getFingerprint('my-org', 'my-app', 'K', environment)

      expect(requestPaths()).toEqual([
        ['repos', 'my-org', 'my-app', 'environments', environment],
        ['repos', 'my-org', 'my-app', 'environments', environment, 'variables', 'K__FINGERPRINT'],
      ])
    })

    it.each(['.', '..', ''])('%j, which no encoding keeps in place, is refused before any request', async (name) => {
      await expect(store.getFingerprint(name, 'my-app', 'K')).rejects.toThrow(`GitHub owner ${JSON.stringify(name)} cannot be part of a URL path`)
      await expect(store.upsertFingerprint('my-org', name, 'K', 'fp:1')).rejects.toThrow(`GitHub repository ${JSON.stringify(name)} cannot be part of a URL path`)
      await expect(store.upsertSecret('my-org', 'my-app', name, 'v')).rejects.toThrow(`GitHub secret name ${JSON.stringify(name)} cannot be part of a URL path`)
      await expect(store.upsertSecret('my-org', 'my-app', 'K', 'v', name)).rejects.toThrow(`GitHub environment ${JSON.stringify(name)} cannot be part of a URL path`)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('a secret name that cannot be a segment is refused before the environment is looked up', async () => {
      await expect(store.upsertSecret('my-org', 'my-app', '..', 'v', 'production-deploy')).rejects.toThrow('GitHub secret name ".." cannot be part of a URL path')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})
