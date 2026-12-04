import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NeonDatabaseProvider } from './neon.js'

function okJson(body: unknown) {
  return { ok: true, status: 200, json: async () => body }
}

function errJson(status: number, message: string) {
  return { ok: false, status, json: async () => ({ message }) }
}

describe('NeonDatabaseProvider', () => {
  let provider: NeonDatabaseProvider
  let mockFetch: ReturnType<typeof vi.fn>

  beforeEach(() => {
    mockFetch = vi.fn()
    vi.stubGlobal('fetch', mockFetch)
    provider = new NeonDatabaseProvider('neon-api-key')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('resetRolePassword', () => {
    it('POSTs to Neon API and returns the new password', async () => {
      mockFetch.mockResolvedValueOnce(okJson({
        role: { password: 'new-password-123' },
      }))

      const result = await provider.resetRolePassword('proj_1', 'br_main', 'neondb_owner')

      expect(mockFetch).toHaveBeenCalledWith(
        'https://console.neon.tech/api/v2/projects/proj_1/branches/br_main/roles/neondb_owner/reset_password',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            Authorization: 'Bearer neon-api-key',
            'Content-Type': 'application/json',
          }),
        }),
      )

      expect(result).toBe('new-password-123')
    })

    it('throws on API error', async () => {
      mockFetch.mockResolvedValueOnce(errJson(403, 'Forbidden'))

      await expect(
        provider.resetRolePassword('proj_1', 'br_main', 'neondb_owner'),
      ).rejects.toThrow('Neon API error (403): Forbidden')
    })
  })

  describe('getConnectionUri', () => {
    it('GETs connection URI with correct query params', async () => {
      mockFetch.mockResolvedValueOnce(okJson({
        uri: 'postgresql://neondb_owner:pw@host.neon.tech/neondb',
      }))

      const result = await provider.getConnectionUri('proj_1', 'br_main', 'neondb_owner')

      expect(mockFetch).toHaveBeenCalledWith(
        'https://console.neon.tech/api/v2/projects/proj_1/connection_uri?branch_id=br_main&role_name=neondb_owner&database_name=neondb&pooled=false',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            Authorization: 'Bearer neon-api-key',
            'Content-Type': 'application/json',
          }),
        }),
      )

      expect(result).toBe('postgresql://neondb_owner:pw@host.neon.tech/neondb')
    })

    it('throws on API error', async () => {
      mockFetch.mockResolvedValueOnce(errJson(404, 'Project not found'))

      await expect(
        provider.getConnectionUri('proj_1', 'br_main', 'neondb_owner'),
      ).rejects.toThrow('Neon API error (404): Project not found')
    })
  })
  describe('an identifier cannot leave its own path segment', () => {
    const HOSTILE = ['other/project', '../../users/me', 'x/../../y', 'x?cursor=1', 'x#y', '%2e%2e', '..%2f..']

    function requestUrl(): URL {
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const url = new URL(String(mockFetch.mock.calls[0][0]))
      expect(url.origin).toBe('https://console.neon.tech')
      expect(url.hash).toBe('')
      return url
    }

    const segments = (url: URL): string[] => url.pathname.split('/').slice(1).map(decodeURIComponent)

    it.each(HOSTILE)('resetRolePassword with %j as the project, the branch and the role', async (value) => {
      mockFetch.mockResolvedValueOnce(okJson({ role: { password: 'new-password-123' } }))

      await provider.resetRolePassword(value, value, value)

      const url = requestUrl()
      expect(segments(url)).toEqual(['api', 'v2', 'projects', value, 'branches', value, 'roles', value, 'reset_password'])
      expect(url.search).toBe('')
    })

    it.each(HOSTILE)('getConnectionUri with %j as the project, the branch and the role', async (value) => {
      mockFetch.mockResolvedValueOnce(okJson({ uri: 'postgresql://app_user:pw@db.example.test/neondb' }))

      await provider.getConnectionUri(value, value, value)

      const url = requestUrl()
      expect(segments(url)).toEqual(['api', 'v2', 'projects', value, 'connection_uri'])
      expect([...url.searchParams]).toEqual([
        ['branch_id', value],
        ['role_name', value],
        ['database_name', 'neondb'],
        ['pooled', 'false'],
      ])
    })

    it.each(['.', '..', ''])('%j, which no encoding keeps in place, is refused before any request', async (name) => {
      const quoted = JSON.stringify(name)
      await expect(provider.resetRolePassword(name, 'br-1', 'app_user')).rejects.toThrow(`Neon project id ${quoted} cannot be part of a URL path`)
      await expect(provider.resetRolePassword('proj-1', name, 'app_user')).rejects.toThrow(`Neon branch id ${quoted} cannot be part of a URL path`)
      await expect(provider.resetRolePassword('proj-1', 'br-1', name)).rejects.toThrow(`Neon role name ${quoted} cannot be part of a URL path`)
      await expect(provider.getConnectionUri(name, 'br-1', 'app_user')).rejects.toThrow(`Neon project id ${quoted} cannot be part of a URL path`)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})
