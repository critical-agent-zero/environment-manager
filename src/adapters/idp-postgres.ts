import pg from 'pg'
import type { IdpDatabaseWriter, OidcClientSecrets } from '../types.js'

function normalizeSslMode(uri: string): string {
  return uri.replace(/sslmode=(prefer|require|verify-ca)/, 'sslmode=verify-full')
}

export class PostgresIdpDatabaseWriter implements IdpDatabaseWriter {
  async readOidcClientSecret(connectionUri: string, oidcClientId: string): Promise<string | null> {
    const client = new pg.Client({ connectionString: normalizeSslMode(connectionUri) })
    await client.connect()
    try {
      const result = await client.query(
        'SELECT client_secret FROM oidc_clients WHERE client_id = $1',
        [oidcClientId],
      )
      if (result.rows.length === 0) return null
      return result.rows[0].client_secret
    } finally {
      await client.end()
    }
  }

  async updateOidcClientSecret(connectionUri: string, oidcClientId: string, newSecret: string): Promise<void> {
    const client = new pg.Client({ connectionString: normalizeSslMode(connectionUri) })
    await client.connect()
    try {
      const result = await client.query(
        'UPDATE oidc_clients SET previous_client_secret = client_secret, client_secret = $1, updated_at = NOW() WHERE client_id = $2',
        [newSecret, oidcClientId],
      )
      if (result.rowCount === 0) {
        throw new Error(`oidc client not found: ${oidcClientId}`)
      }
    } finally {
      await client.end()
    }
  }

  async clearPreviousOidcClientSecret(connectionUri: string, oidcClientId: string): Promise<void> {
    const client = new pg.Client({ connectionString: normalizeSslMode(connectionUri) })
    await client.connect()
    try {
      const result = await client.query(
        'UPDATE oidc_clients SET previous_client_secret = NULL, updated_at = NOW() WHERE client_id = $1',
        [oidcClientId],
      )
      if (result.rowCount === 0) {
        throw new Error(`oidc client not found: ${oidcClientId}`)
      }
    } finally {
      await client.end()
    }
  }

  async readOidcClientSecrets(connectionUri: string, oidcClientId: string): Promise<OidcClientSecrets | null> {
    const client = new pg.Client({ connectionString: normalizeSslMode(connectionUri) })
    await client.connect()
    try {
      const result = await client.query(
        'SELECT client_secret, previous_client_secret FROM oidc_clients WHERE client_id = $1',
        [oidcClientId],
      )
      if (result.rows.length === 0) return null
      const row = result.rows[0]
      return { clientSecret: row.client_secret ?? null, previousClientSecret: row.previous_client_secret ?? null }
    } finally {
      await client.end()
    }
  }

  async replaceOidcClientSecrets(
    connectionUri: string,
    oidcClientId: string,
    from: OidcClientSecrets,
    to: OidcClientSecrets,
  ): Promise<void> {
    const client = new pg.Client({ connectionString: normalizeSslMode(connectionUri) })
    await client.connect()
    try {
      // One statement: it matches the row only while both columns are what was
      // read, so it cannot write over a rotation that ran in between.
      const result = await client.query(
        'UPDATE oidc_clients SET client_secret = $1, previous_client_secret = $2, updated_at = NOW() '
        + 'WHERE client_id = $3 AND client_secret IS NOT DISTINCT FROM $4 AND previous_client_secret IS NOT DISTINCT FROM $5',
        [to.clientSecret, to.previousClientSecret, oidcClientId, from.clientSecret, from.previousClientSecret],
      )
      if (result.rowCount === 0) {
        throw new Error(
          `oidc client ${oidcClientId} changed in the database since it was read, or is gone: nothing was written; run the command again`,
        )
      }
    } finally {
      await client.end()
    }
  }
}
