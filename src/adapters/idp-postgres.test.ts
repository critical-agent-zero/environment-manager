import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockQuery = vi.fn()
const mockConnect = vi.fn()
const mockEnd = vi.fn()

vi.mock('pg', () => ({
  default: {
    // A function, not an arrow: the code calls `new pg.Client()`, and vitest 4+ constructs the mock.
    Client: vi.fn(function () {
      return { connect: mockConnect, query: mockQuery, end: mockEnd }
    }),
  },
}))

import pg from 'pg'
import { PostgresIdpDatabaseWriter } from './idp-postgres.js'

describe('PostgresIdpDatabaseWriter', () => {
  let writer: PostgresIdpDatabaseWriter

  beforeEach(() => {
    vi.clearAllMocks()
    writer = new PostgresIdpDatabaseWriter()
  })

  it('updates OIDC client secret via SQL, preserving previous secret', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 1 })

    await writer.updateOidcClientSecret(
      'postgresql://user:pw@host/db',
      'client-abc',
      'new-secret-xyz',
    )

    expect(pg.Client).toHaveBeenCalledWith({
      connectionString: 'postgresql://user:pw@host/db',
    })
    expect(mockConnect).toHaveBeenCalled()
    expect(mockQuery).toHaveBeenCalledWith(
      'UPDATE oidc_clients SET previous_client_secret = client_secret, client_secret = $1, updated_at = NOW() WHERE client_id = $2',
      ['new-secret-xyz', 'client-abc'],
    )
    expect(mockEnd).toHaveBeenCalled()
  })

  it('throws when OIDC client not found', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 0 })

    await expect(
      writer.updateOidcClientSecret(
        'postgresql://user:pw@host/db',
        'missing-client',
        'secret',
      ),
    ).rejects.toThrow('oidc client not found: missing-client')

    expect(mockEnd).toHaveBeenCalled()
  })

  it('normalizes sslmode to verify-full', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 1 })

    await writer.updateOidcClientSecret(
      'postgresql://user:pw@host/db?sslmode=require',
      'client-abc',
      'secret',
    )

    expect(pg.Client).toHaveBeenCalledWith({
      connectionString: 'postgresql://user:pw@host/db?sslmode=verify-full',
    })
  })

  it('normalizes sslmode=prefer to verify-full', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 1 })

    await writer.updateOidcClientSecret(
      'postgresql://user:pw@host/db?sslmode=prefer',
      'client-abc',
      'secret',
    )

    expect(pg.Client).toHaveBeenCalledWith({
      connectionString: 'postgresql://user:pw@host/db?sslmode=verify-full',
    })
  })

  it('normalizes sslmode=verify-ca to verify-full', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 1 })

    await writer.updateOidcClientSecret(
      'postgresql://user:pw@host/db?sslmode=verify-ca',
      'client-abc',
      'secret',
    )

    expect(pg.Client).toHaveBeenCalledWith({
      connectionString: 'postgresql://user:pw@host/db?sslmode=verify-full',
    })
  })

  it('always calls client.end() even when query throws', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection lost'))

    await expect(
      writer.updateOidcClientSecret(
        'postgresql://user:pw@host/db',
        'client-abc',
        'secret',
      ),
    ).rejects.toThrow('connection lost')

    expect(mockEnd).toHaveBeenCalled()
  })

  describe('clearPreviousOidcClientSecret', () => {
    it('clears previous_client_secret via SQL', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1 })

      await writer.clearPreviousOidcClientSecret(
        'postgresql://user:pw@host/db',
        'client-abc',
      )

      expect(pg.Client).toHaveBeenCalledWith({
        connectionString: 'postgresql://user:pw@host/db',
      })
      expect(mockConnect).toHaveBeenCalled()
      expect(mockQuery).toHaveBeenCalledWith(
        'UPDATE oidc_clients SET previous_client_secret = NULL, updated_at = NOW() WHERE client_id = $1',
        ['client-abc'],
      )
      expect(mockEnd).toHaveBeenCalled()
    })

    it('throws when OIDC client not found', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0 })

      await expect(
        writer.clearPreviousOidcClientSecret(
          'postgresql://user:pw@host/db',
          'missing-client',
        ),
      ).rejects.toThrow('oidc client not found: missing-client')

      expect(mockEnd).toHaveBeenCalled()
    })

    it('always calls client.end() even when query throws', async () => {
      mockQuery.mockRejectedValueOnce(new Error('connection lost'))

      await expect(
        writer.clearPreviousOidcClientSecret(
          'postgresql://user:pw@host/db',
          'client-abc',
        ),
      ).rejects.toThrow('connection lost')

      expect(mockEnd).toHaveBeenCalled()
    })
  })

  describe('readOidcClientSecrets', () => {
    it('reads both columns of one client in one statement', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ client_secret: 'sha256:aa', previous_client_secret: 'sha256:bb' }] })

      const stored = await writer.readOidcClientSecrets('postgresql://user:pw@host/db?sslmode=require', 'client-abc')

      expect(stored).toEqual({ clientSecret: 'sha256:aa', previousClientSecret: 'sha256:bb' })
      expect(pg.Client).toHaveBeenCalledWith({ connectionString: 'postgresql://user:pw@host/db?sslmode=verify-full' })
      expect(mockQuery).toHaveBeenCalledExactlyOnceWith(
        'SELECT client_secret, previous_client_secret FROM oidc_clients WHERE client_id = $1',
        ['client-abc'],
      )
      expect(mockEnd).toHaveBeenCalled()
    })

    it('gives a column that is NULL as null', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ client_secret: 'sha256:aa', previous_client_secret: null }] })
      expect(await writer.readOidcClientSecrets('postgresql://user:pw@host/db', 'client-abc'))
        .toEqual({ clientSecret: 'sha256:aa', previousClientSecret: null })
    })

    it('gives null for a client the table does not have', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] })
      expect(await writer.readOidcClientSecrets('postgresql://user:pw@host/db', 'missing-client')).toBeNull()
      expect(mockEnd).toHaveBeenCalled()
    })

    it('always calls client.end() even when query throws', async () => {
      mockQuery.mockRejectedValueOnce(new Error('connection lost'))
      await expect(writer.readOidcClientSecrets('postgresql://user:pw@host/db', 'client-abc')).rejects.toThrow('connection lost')
      expect(mockEnd).toHaveBeenCalled()
    })
  })

  describe('replaceOidcClientSecrets', () => {
    const from = { clientSecret: 'plain-current', previousClientSecret: null }
    const to = { clientSecret: 'sha256:aa', previousClientSecret: null }

    it('sets both columns in place, and only in a row that still holds what was read', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1 })

      await writer.replaceOidcClientSecrets('postgresql://user:pw@host/db?sslmode=require', 'client-abc', from, to)

      expect(pg.Client).toHaveBeenCalledWith({ connectionString: 'postgresql://user:pw@host/db?sslmode=verify-full' })
      expect(mockQuery).toHaveBeenCalledExactlyOnceWith(
        'UPDATE oidc_clients SET client_secret = $1, previous_client_secret = $2, updated_at = NOW() '
        + 'WHERE client_id = $3 AND client_secret IS NOT DISTINCT FROM $4 AND previous_client_secret IS NOT DISTINCT FROM $5',
        ['sha256:aa', null, 'client-abc', 'plain-current', null],
      )
      expect(mockEnd).toHaveBeenCalled()
    })

    it('throws, having written nothing, when the row changed since it was read or is gone', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0 })

      const replace = writer.replaceOidcClientSecrets('postgresql://user:pw@host/db', 'client-abc', from, to)

      await expect(replace).rejects.toThrow(
        'oidc client client-abc changed in the database since it was read, or is gone: nothing was written; run the command again',
      )
      expect(mockQuery).toHaveBeenCalledTimes(1)
      expect(mockEnd).toHaveBeenCalled()
    })

    it('puts no stored value in the message of that error', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0 })
      const error = await writer.replaceOidcClientSecrets('postgresql://user:pw@host/db', 'client-abc', from, to).catch((e: Error) => e.message)
      expect(error).not.toContain('plain-current')
      expect(error).not.toContain('sha256:aa')
    })

    it('always calls client.end() even when query throws', async () => {
      mockQuery.mockRejectedValueOnce(new Error('connection lost'))
      await expect(writer.replaceOidcClientSecrets('postgresql://user:pw@host/db', 'client-abc', from, to)).rejects.toThrow('connection lost')
      expect(mockEnd).toHaveBeenCalled()
    })
  })
})
