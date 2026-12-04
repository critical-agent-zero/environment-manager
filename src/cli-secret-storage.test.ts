import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js')

// One database and two OIDC clients in it. The provider keeps the secret of
// `web-app` hashed; `admin-app` has no `secretStorage`, so it is plaintext.
const ROTATION_YAML = `
databases:
  - name: main
    neon: { projectId: "proj-main", productionBranchId: "br-main-prod", previewBranchId: "br-main-preview", roleName: app_user }
    onePassword: { itemId: "main-item", field: "connection_string" }
secrets:
  - name: web-client-secret
    type: idp-client
    oidcClientId: web-app
    idpDatabase: main
    secretStorage: sha256
    onePassword: { itemId: "oidc-item", field: "web_client_secret" }
    environments: [production]
  - name: admin-client-secret
    type: idp-client
    oidcClientId: admin-app
    idpDatabase: main
    onePassword: { itemId: "oidc-item", field: "admin_client_secret" }
    environments: [production]
  - name: session-secret
    type: random
    onePassword: { itemId: "session-item", field: "session_secret" }
    environments: [production]
`

// Placeholders for the values a rotation replaced and put in place.
const OLD = 'old-value-of-the-web-client'
const NEW = 'new-value-of-the-web-client'
const ADMIN = 'value-of-the-admin-client'
const ADMIN_OLD = 'old-value-of-the-admin-client'

/** A value as `secretStorage: sha256` keeps it. */
const digest = (value: string): string => `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`

// A stand-in for `op` in the only PATH directory. It keeps each field in a
// file of EM_TEST_OP: `item edit` writes it and `item get` reads it back, as
// 1Password would. The value of an edit is left out of the record of calls.
const OP_STUB = `#!/bin/sh
case "$1 $2" in
  "item edit")
    printf 'op item edit %s %s\\n' "$3" "\${4%%=*}" >> "$EM_TEST_CALLS"
    printf '%s\\n' "\${4#*=}" > "$EM_TEST_OP/$3.\${4%%\\[*}"
    ;;
  "item get")
    printf 'op %s\\n' "$*" >> "$EM_TEST_CALLS"
    IFS= read -r value < "$EM_TEST_OP/$3.\${5#label=}" || exit 1
    printf '%s\\n' "$value"
    ;;
  *) printf 'op %s\\n' "$*" >> "$EM_TEST_CALLS" ;;
esac
`
const TOOL_STUB = (tool: string) => `#!/bin/sh\nprintf '${tool} %s\\n' "$*" >> "$EM_TEST_CALLS"\n`

const SELECT = 'SELECT client_secret FROM oidc_clients WHERE client_id = $1'
const SELECT_BOTH = 'SELECT client_secret, previous_client_secret FROM oidc_clients WHERE client_id = $1'
const UPDATE = 'UPDATE oidc_clients SET previous_client_secret = client_secret, client_secret = $1, updated_at = NOW() WHERE client_id = $2'
const CLEAR = 'UPDATE oidc_clients SET previous_client_secret = NULL, updated_at = NOW() WHERE client_id = $1'
const REPLACE = 'UPDATE oidc_clients SET client_secret = $1, previous_client_secret = $2, updated_at = NOW() '
  + 'WHERE client_id = $3 AND client_secret IS NOT DISTINCT FROM $4 AND previous_client_secret IS NOT DISTINCT FROM $5'

// Loaded before the CLI. fetch answers as the Neon API would. The `pg` client
// is replaced by one that keeps the oidc_clients table in the JSON file
// EM_TEST_DB and understands the five statements the tool sends, so nothing
// here can reach a real service. Only the statement is recorded, never its
// parameters. EM_TEST_PG_FAILS makes a statement that starts with it fail.
// EM_TEST_PG_RACE is a value another writer gives client_secret right after
// both columns were read.
const STUBS = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const record = (line) => appendFileSync(process.env.EM_TEST_CALLS, line + '\\n')

globalThis.fetch = async (url, init = {}) => {
  record(\`fetch \${init.method ?? 'GET'} \${url}\`)
  const body = String(url).includes('/reset_password')
    ? { role: { password: 'db-password' } }
    : { uri: 'postgres://app_user:db-password@db.example.test/neondb' }
  return new Response(JSON.stringify(body), { status: 200 })
}

const pg = createRequire(${JSON.stringify(CLI_PATH)})('pg')
const load = () => JSON.parse(readFileSync(process.env.EM_TEST_DB, 'utf-8'))
const save = (table) => writeFileSync(process.env.EM_TEST_DB, JSON.stringify(table))
pg.Client = class {
  async connect() {}
  async end() {}
  async query(sql, params) {
    record(\`pg \${sql}\`)
    const fails = process.env.EM_TEST_PG_FAILS
    if (fails && sql.startsWith(fails)) throw new Error('the database refused the statement')
    const table = load()
    if (sql === ${JSON.stringify(SELECT)}) {
      const row = table[params[0]]
      return { rows: row ? [{ client_secret: row.client_secret }] : [], rowCount: row ? 1 : 0 }
    }
    if (sql === ${JSON.stringify(SELECT_BOTH)}) {
      const row = table[params[0]]
      const rows = row ? [{ client_secret: row.client_secret, previous_client_secret: row.previous_client_secret }] : []
      if (row && process.env.EM_TEST_PG_RACE) {
        row.client_secret = process.env.EM_TEST_PG_RACE
        save(table)
      }
      return { rows, rowCount: rows.length }
    }
    if (sql === ${JSON.stringify(UPDATE)}) {
      const row = table[params[1]]
      if (!row) return { rowCount: 0 }
      row.previous_client_secret = row.client_secret
      row.client_secret = params[0]
      save(table)
      return { rowCount: 1 }
    }
    if (sql === ${JSON.stringify(CLEAR)}) {
      const row = table[params[0]]
      if (!row) return { rowCount: 0 }
      row.previous_client_secret = null
      save(table)
      return { rowCount: 1 }
    }
    if (sql === ${JSON.stringify(REPLACE)}) {
      const row = table[params[2]]
      // IS NOT DISTINCT FROM: NULL matches NULL.
      if (!row || row.client_secret !== params[3] || row.previous_client_secret !== params[4]) return { rowCount: 0 }
      row.client_secret = params[0]
      row.previous_client_secret = params[1]
      save(table)
      return { rowCount: 1 }
    }
    throw new Error('a statement the stand-in does not know: ' + sql)
  }
}
`

type Row = { client_secret: string; previous_client_secret: string | null }
type Table = Record<string, Row>

describe('secretStorage: sha256 for an OIDC client secret', () => {
  let repo: string
  let calls: string
  let state: string
  let db: string
  let op: string

  /** Runs the CLI away from a terminal, with the tool's own credentials in the environment. */
  function run(args: string[], extra: Record<string, string> = {}): { code: number; out: string } {
    const env: Record<string, string> = {
      PATH: join(repo, 'bin'),
      HOME: repo,
      EM_STATE_FILE: state,
      EM_DATA_HOME: join(repo, 'data'),
      EM_TEST_CALLS: calls,
      EM_TEST_DB: db,
      EM_TEST_OP: op,
      NEON_API_KEY: 'x',
      GITHUB_TOKEN: 'x',
      ...extra,
    }
    try {
      const out = execFileSync(
        process.execPath,
        ['--import', pathToFileURL(join(repo, 'stubs.mjs')).href, CLI_PATH, ...args],
        { cwd: repo, encoding: 'utf-8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, killSignal: 'SIGKILL' },
      )
      return { code: 0, out }
    } catch (err: any) {
      // A CLI that hangs is stopped and fails the test here: vitest's own timer cannot fire during a synchronous spawn.
      if (err.code === 'ETIMEDOUT') throw new Error(`environment-manager ${args.join(' ')} did not exit within 15 s and was stopped`)
      return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
    }
  }

  /** Every call to op, gh, osascript, the network or the database, in order. */
  function recordedCalls(): string[] {
    return existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n') : []
  }

  /** The statements sent to the database since the last call of this function, in order. */
  let seen = 0
  function statements(): string[] {
    const all = recordedCalls().filter((c) => c.startsWith('pg ')).map((c) => c.slice(3))
    const fresh = all.slice(seen)
    seen = all.length
    return fresh
  }

  const table = (): Table => JSON.parse(readFileSync(db, 'utf-8'))
  const setTable = (rows: Table) => writeFileSync(db, JSON.stringify(rows))
  const setRotationYaml = (yaml: string) => writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), yaml)
  /** What 1Password holds for a field of the OIDC item. */
  const inOnePassword = (field: string) => readFileSync(join(op, `oidc-item.${field}`), 'utf-8').trim()
  const setOnePassword = (field: string, value: string) => writeFileSync(join(op, `oidc-item.${field}`), `${value}\n`)

  const ADMIN_ROW: Row = { client_secret: ADMIN, previous_client_secret: ADMIN_OLD }
  /** A database from before the key was set: every value is plaintext, and web-app is in sync. */
  const PLAINTEXT: Table = { 'web-app': { client_secret: NEW, previous_client_secret: OLD }, 'admin-app': ADMIN_ROW }
  /** The same, once it is hashed. */
  const HASHED: Table = { 'web-app': { client_secret: digest(NEW), previous_client_secret: digest(OLD) }, 'admin-app': ADMIN_ROW }

  /** No output ever shows a client secret, old or new, its digest, or the database password. */
  function expectNoSecret(out: string): void {
    const rotated = inOnePassword('web_client_secret')
    for (const value of [OLD, NEW, ADMIN, ADMIN_OLD, rotated, 'db-password']) {
      expect(out).not.toContain(value)
      expect(out).not.toContain(digest(value).slice('sha256:'.length))
    }
    expect(out).not.toMatch(/sha256:[0-9a-f]/)
  }

  /** Neither column of web-app holds anything but a digest or NULL. */
  function expectOnlyDigests(row: Row): void {
    expect(row.client_secret).toMatch(/^sha256:[0-9a-f]{64}$/)
    if (row.previous_client_secret !== null) expect(row.previous_client_secret).toMatch(/^sha256:[0-9a-f]{64}$/)
  }

  const WEB = 'web-app (web-client-secret)'
  const NOT_HASHED = `  ! ${WEB}: in sync, NOT HASHED: client_secret and previous_client_secret hold plaintext, which --apply replaces in place with its sha256 digest\n`
  const HASHED_IN_PLACE = `  + ${WEB}: hashed in place: client_secret and previous_client_secret held plaintext, now replaced by its sha256 digest; the secret itself is unchanged\n`
  const CLEAR_COMMAND = 'environment-manager clear-previous production web-client-secret --apply'

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'em-storage-'))
    calls = join(repo, 'calls.log')
    state = join(repo, 'state.json')
    db = join(repo, 'oidc_clients.json')
    op = join(repo, 'op-items')
    seen = 0
    mkdirSync(join(repo, '.environment-manager'))
    setRotationYaml(ROTATION_YAML)
    writeFileSync(join(repo, 'stubs.mjs'), STUBS)
    mkdirSync(op)
    setOnePassword('web_client_secret', NEW)
    setOnePassword('admin_client_secret', ADMIN)
    setTable(HASHED)
    mkdirSync(join(repo, 'bin'))
    writeFileSync(join(repo, 'bin', 'op'), OP_STUB)
    for (const tool of ['gh', 'osascript']) writeFileSync(join(repo, 'bin', tool), TOOL_STUB(tool))
    for (const tool of ['op', 'gh', 'osascript']) chmodSync(join(repo, 'bin', tool), 0o755)
  })

  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  describe('sync', () => {
    it('is in sync when the database holds the digest of the 1Password value, and writes nothing', () => {
      for (const args of [['sync', 'production'], ['sync', 'production', '--apply']]) {
        const { code, out } = run(args)
        expect(code).toBe(0)
        expect(out).toContain(`  = ${WEB}: in sync\n`)
        expect(out).toContain('  = admin-app (admin-client-secret): in sync\n')
        // Both columns of the hashed client in one read; the plaintext client as before.
        expect(statements()).toEqual([SELECT_BOTH, SELECT])
        expectNoSecret(out)
      }
      expect(table()).toEqual(HASHED)
    })

    describe('the first sync after the key is set, with plaintext in both columns', () => {
      beforeEach(() => setTable(PLAINTEXT))

      it('a preview reports the pending conversion, and writes nothing', () => {
        const { code, out } = run(['sync', 'production'])
        expect(code).toBe(0)
        expect(out).toContain(NOT_HASHED)
        expect(out).toContain('  = admin-app (admin-client-secret): in sync\n')
        expect(table()).toEqual(PLAINTEXT)
        expect(statements()).toEqual([SELECT_BOTH, SELECT])
        expectNoSecret(out)
      })

      it('--apply hashes both columns in place, and the next sync reports in sync', () => {
        const { code, out } = run(['sync', 'production', '--apply'])
        expect(code).toBe(0)
        expect(out).toContain(HASHED_IN_PLACE)
        // In place: the plaintext client_secret did not move to previous_client_secret.
        expect(table()['web-app']).toEqual({ client_secret: digest(NEW), previous_client_secret: digest(OLD) })
        expect(statements()).toEqual([SELECT_BOTH, REPLACE, SELECT])
        // Nothing was rotated or kept, so nothing is said about a previous value.
        expect(out).not.toContain('The old value was kept')
        expect(inOnePassword('web_client_secret')).toBe(NEW)
        expectNoSecret(out)

        // A client without the key stays plaintext.
        expect(table()['admin-app']).toEqual(ADMIN_ROW)
        expect(out).toContain('  = admin-app (admin-client-secret): in sync\n')

        const again = run(['sync', 'production', '--apply'])
        expect(again.out).toContain(`  = ${WEB}: in sync\n`)
        expect(statements()).toEqual([SELECT_BOTH, SELECT])
        expect(table()).toEqual(HASHED)
      })

      it('names the one column that holds plaintext, and leaves a NULL previous value NULL', () => {
        setTable({ 'web-app': { client_secret: NEW, previous_client_secret: null }, 'admin-app': ADMIN_ROW })
        expect(run(['sync', 'production']).out)
          .toContain(`  ! ${WEB}: in sync, NOT HASHED: client_secret holds plaintext, which --apply replaces in place with its sha256 digest\n`)
        expect(run(['sync', 'production', '--apply']).out)
          .toContain(`  + ${WEB}: hashed in place: client_secret held plaintext, now replaced by its sha256 digest; the secret itself is unchanged\n`)
        expect(table()['web-app']).toEqual({ client_secret: digest(NEW), previous_client_secret: null })
      })

      it('a row another writer changed after it was read is left as that writer made it', () => {
        const { out } = run(['sync', 'production', '--apply'], { EM_TEST_PG_RACE: 'value-of-another-writer' })
        expect(out).toContain(`  x ${WEB}: error — database operation failed: Error: oidc client web-app changed in the database since it was read, or is gone: nothing was written; run the command again`)
        expect(table()['web-app']).toEqual({ client_secret: 'value-of-another-writer', previous_client_secret: OLD })
        expect(statements()).toEqual([SELECT_BOTH, REPLACE, SELECT])
        expectNoSecret(out)
      })

      it('a conversion the database refuses is reported, and nothing is written', () => {
        const { out } = run(['sync', 'production', '--apply'], { EM_TEST_PG_FAILS: 'UPDATE oidc_clients SET client_secret = $1' })
        expect(out).toContain(`  x ${WEB}: error — database operation failed: Error: the database refused the statement`)
        expect(table()).toEqual(PLAINTEXT)
      })
    })

    describe('when 1Password has a value the database does not', () => {
      it('over a digest: the new digest is stored, and the old digest moves to previous_client_secret', () => {
        setTable({ 'web-app': { client_secret: digest(OLD), previous_client_secret: null }, 'admin-app': ADMIN_ROW })

        const preview = run(['sync', 'production'])
        expect(preview.out).toContain(`  ! ${WEB}: DRIFT (db != 1password)\n`)
        expect(table()['web-app']).toEqual({ client_secret: digest(OLD), previous_client_secret: null })
        statements()

        const { code, out } = run(['sync', 'production', '--apply'])
        expect(code).toBe(0)
        expect(out).toContain(`  + ${WEB}: updated\n    The old value was kept as previous_client_secret: a provider that checks both columns still accepts it. To clear it: ${CLEAR_COMMAND}\n`)
        expect(table()['web-app']).toEqual({ client_secret: digest(NEW), previous_client_secret: digest(OLD) })
        expect(statements()).toEqual([SELECT_BOTH, UPDATE, SELECT])
        expectNoSecret(out)

        expect(run(['sync', 'production']).out).toContain(`  = ${WEB}: in sync\n`)
      })

      it('over a plaintext: the new digest is stored, and the digest of the old value beside it, never its plaintext', () => {
        setTable({ 'web-app': { client_secret: OLD, previous_client_secret: 'an-older-value' }, 'admin-app': ADMIN_ROW })

        expect(run(['sync', 'production']).out).toContain(`  ! ${WEB}: DRIFT (db != 1password)\n`)
        statements()

        const { code, out } = run(['sync', 'production', '--apply'])
        expect(code).toBe(0)
        expect(out).toContain(`  + ${WEB}: updated\n`)
        expect(table()['web-app']).toEqual({ client_secret: digest(NEW), previous_client_secret: digest(OLD) })
        // One statement: there is no moment with the old plaintext in previous_client_secret.
        expect(statements()).toEqual([SELECT_BOTH, REPLACE, SELECT])
        expectNoSecret(out)

        expect(run(['sync', 'production']).out).toContain(`  = ${WEB}: in sync\n`)
      })
    })
  })

  describe('rotate', () => {
    const ROTATE = ['rotate', 'production', '--apply', '--yes', '--secret', 'web-client-secret']

    it('stores the digest of the new value and moves the old digest to previous_client_secret', () => {
      const { code, out } = run(ROTATE)
      expect(code).toBe(0)
      const rotated = inOnePassword('web_client_secret')
      // 1Password holds the value itself, which is what clients are given.
      expect(rotated).toMatch(/^[0-9a-f]{64}$/)
      expect(rotated).not.toBe(NEW)
      expect(table()['web-app']).toEqual({ client_secret: digest(rotated), previous_client_secret: digest(NEW) })
      expect(statements()).toEqual([SELECT_BOTH, UPDATE, SELECT])
      // The database file holds the new value nowhere.
      expect(readFileSync(db, 'utf-8')).not.toContain(rotated)
      expect(out).toContain(`  + ${WEB}: updated\n`)
      expectNoSecret(out)

      expect(run(['sync', 'production']).out).toContain(`  = ${WEB}: in sync\n`)
    })

    it('of a client that is not hashed yet leaves no plaintext behind', () => {
      setTable(PLAINTEXT)
      const { code } = run(ROTATE)
      expect(code).toBe(0)
      const rotated = inOnePassword('web_client_secret')
      expect(table()['web-app']).toEqual({ client_secret: digest(rotated), previous_client_secret: digest(NEW) })
      expect(statements()).toEqual([SELECT_BOTH, REPLACE, SELECT])
    })

    it('--clear-previous stores the new digest, then clears the old one', () => {
      const { code, out } = run([...ROTATE, '--clear-previous'])
      expect(code).toBe(0)
      const rotated = inOnePassword('web_client_secret')
      expect(table()['web-app']).toEqual({ client_secret: digest(rotated), previous_client_secret: null })
      expect(out).toContain(`  + ${WEB}: updated\n`)
      expect(out).toContain(`  - ${WEB}: previous client secret cleared; the old value no longer works`)
      // The clear comes after the update, once the row was read back with the new digest in it.
      expect(statements()).toEqual([SELECT_BOTH, UPDATE, SELECT, SELECT_BOTH, CLEAR])
      expect(table()['admin-app']).toEqual(ADMIN_ROW)
      expectNoSecret(out)
    })

    it('--clear-previous of a client that is not hashed yet: the new digest, and nothing beside it', () => {
      setTable(PLAINTEXT)
      const { code } = run([...ROTATE, '--clear-previous'])
      expect(code).toBe(0)
      expect(table()['web-app']).toEqual({ client_secret: digest(inOnePassword('web_client_secret')), previous_client_secret: null })
      expect(statements()).toEqual([SELECT_BOTH, REPLACE, SELECT, SELECT_BOTH, CLEAR])
    })

    it('--clear-previous clears nothing when the database could not be given the new digest', () => {
      const { code, out } = run([...ROTATE, '--clear-previous'], { EM_TEST_PG_FAILS: 'UPDATE oidc_clients SET previous_client_secret = client_secret' })
      expect(code).toBe(1)
      expect(out).toContain(`x ${WEB}: previous client secret NOT cleared: the new value did not reach the database`)
      expect(table()).toEqual(HASHED)
      expect(statements()).not.toContain(CLEAR)
      expectNoSecret(out)
    })
  })

  describe('clear-previous', () => {
    it('accepts a stored digest of the 1Password value: a preview writes nothing, and --apply clears', () => {
      const preview = run(['clear-previous', 'production', 'web-client-secret'])
      expect(preview.code).toBe(0)
      expect(preview.out).toContain(`[DRY RUN] ${WEB}: the database holds the value 1Password has, so --apply would clear previous_client_secret in production.`)
      expect(table()).toEqual(HASHED)
      expect(statements()).toEqual([SELECT_BOTH])
      expectNoSecret(preview.out)

      const { code, out } = run(['clear-previous', 'production', 'web-client-secret', '--apply'])
      expect(code).toBe(0)
      expect(out).toContain(`  - ${WEB}: previous client secret cleared in production; the old value no longer works`)
      expect(table()['web-app']).toEqual({ client_secret: digest(NEW), previous_client_secret: null })
      expect(statements()).toEqual([SELECT_BOTH, CLEAR])
      expect(table()['admin-app']).toEqual(ADMIN_ROW)
      expectNoSecret(out)
    })

    it.each([
      ['the digest of another value', digest(OLD)],
      ['another plaintext', OLD],
    ])('refuses a real difference, %s: it clears nothing and says to sync first; after that sync it clears', (_what, stored) => {
      const drifted: Table = { 'web-app': { client_secret: stored, previous_client_secret: digest('an-older-value') }, 'admin-app': ADMIN_ROW }
      setTable(drifted)

      const refused = run(['clear-previous', 'production', 'web-client-secret', '--apply'])
      expect(refused.out).toContain(`Error: ${WEB}: the client_secret in the database is not the value 1Password holds (drift), so the new value is not in place.`)
      expect(refused.out).toContain('Nothing was cleared. Run `environment-manager sync production --apply` first, then this command again.')
      expect(refused.code).toBe(1)
      expect(table()).toEqual(drifted)
      expect(statements()).toEqual([SELECT_BOTH])
      expectNoSecret(refused.out)

      expect(run(['sync', 'production', '--apply']).code).toBe(0)
      expect(table()['web-app']).toEqual({ client_secret: digest(NEW), previous_client_secret: digest(OLD) })
      expect(run(['clear-previous', 'production', 'web-client-secret', '--apply']).code).toBe(0)
      expect(table()['web-app']).toEqual({ client_secret: digest(NEW), previous_client_secret: null })
    })

    it('accepts a client_secret that is the 1Password value and not hashed yet; the next sync hashes what is left', () => {
      setTable(PLAINTEXT)
      const { code } = run(['clear-previous', 'production', 'web-client-secret', '--apply'])
      expect(code).toBe(0)
      expect(table()['web-app']).toEqual({ client_secret: NEW, previous_client_secret: null })
      expect(statements()).toEqual([SELECT_BOTH, CLEAR])

      expect(run(['sync', 'production', '--apply']).code).toBe(0)
      expect(table()['web-app']).toEqual({ client_secret: digest(NEW), previous_client_secret: null })
    })
  })

  it('a 1Password value that begins with sha256: is refused for the hashed client, and its row is neither read nor written', () => {
    // The digest, put in 1Password where the secret belongs.
    setOnePassword('web_client_secret', digest(NEW))
    const refusal = 'the 1Password value begins with "sha256:", which secretStorage sha256 takes for a digest: '
      + '1Password must hold the secret itself, and a secret cannot begin that way'

    for (const args of [['sync', 'production'], ['sync', 'production', '--apply']]) {
      const { out } = run(args)
      expect(out).toContain(`  x ${WEB}: error — ${refusal}\n`)
      // The client without the key is reconciled as before.
      expect(out).toContain('  = admin-app (admin-client-secret): in sync\n')
      expect(statements()).toEqual([SELECT])
      expectNoSecret(out)
    }

    const cleared = run(['clear-previous', 'production', 'web-client-secret', '--apply'])
    expect(cleared.code).toBe(1)
    expect(cleared.out).toContain(`Error: ${WEB}: ${refusal}`)
    expect(cleared.out).toContain('Nothing was cleared.')
    expect(statements()).toEqual([])
    expectNoSecret(cleared.out)

    expect(table()).toEqual(HASHED)
  })

  it('after every command that writes, neither column of the hashed client holds anything but a digest', () => {
    setTable(PLAINTEXT)
    const commands = [
      ['sync', 'production', '--apply'],
      ['rotate', 'production', '--apply', '--yes', '--secret', 'web-client-secret'],
      ['sync', 'production', '--apply'],
      ['rotate', 'production', '--apply', '--yes', '--secret', 'web-client-secret', '--clear-previous'],
      ['rotate', 'production', '--apply', '--yes', '--mode', 'secrets'],
      ['clear-previous', 'production', 'web-client-secret', '--apply'],
    ]
    for (const args of commands) {
      expect(run(args).code).toBe(0)
      expectOnlyDigests(table()['web-app'])
      expect(table()['web-app'].client_secret).toBe(digest(inOnePassword('web_client_secret')))
    }
  })

  describe('without the key, or with plaintext', () => {
    const PLAIN_YAML = ROTATION_YAML.replace('    secretStorage: sha256\n', '')

    it.each([
      ['no secretStorage', PLAIN_YAML],
      ['secretStorage: plaintext', ROTATION_YAML.replace('secretStorage: sha256', 'secretStorage: plaintext')],
    ])('%s: the value itself is compared and written, with the statements there were', (_what, yaml) => {
      expect(yaml).not.toContain('sha256')
      setRotationYaml(yaml)
      setTable({ 'web-app': { client_secret: OLD, previous_client_secret: null }, 'admin-app': ADMIN_ROW })

      expect(run(['sync', 'production']).out).toContain(`  ! ${WEB}: DRIFT (db != 1password)\n`)
      const { code, out } = run(['sync', 'production', '--apply'])
      expect(code).toBe(0)
      expect(out).toContain(`  + ${WEB}: updated\n`)
      expect(table()['web-app']).toEqual({ client_secret: NEW, previous_client_secret: OLD })

      expect(run(['sync', 'production', '--apply']).out).toContain(`  = ${WEB}: in sync\n`)
      expect(run(['clear-previous', 'production', 'web-client-secret', '--apply']).code).toBe(0)
      expect(table()['web-app']).toEqual({ client_secret: NEW, previous_client_secret: null })

      expect(run(['rotate', 'production', '--apply', '--yes', '--secret', 'web-client-secret']).code).toBe(0)
      expect(table()['web-app']).toEqual({ client_secret: inOnePassword('web_client_secret'), previous_client_secret: NEW })

      // Neither of the two statements of hashed storage was sent, and nothing was hashed.
      const sent = new Set(statements())
      expect([...sent].sort()).toEqual([CLEAR, SELECT, UPDATE].sort())
      expect(readFileSync(db, 'utf-8')).not.toContain('sha256:')
    })

    it('plaintext in both columns is in sync, and stays as it is', () => {
      setRotationYaml(PLAIN_YAML)
      setTable(PLAINTEXT)
      const { out } = run(['sync', 'production', '--apply'])
      expect(out).toContain(`  = ${WEB}: in sync\n`)
      expect(out).not.toContain('HASHED')
      expect(table()).toEqual(PLAINTEXT)
    })

    it('switching back from sha256: the plaintext is written over the digest, which no longer matches', () => {
      setRotationYaml(PLAIN_YAML)
      const { code, out } = run(['sync', 'production', '--apply'])
      expect(code).toBe(0)
      expect(out).toContain(`  + ${WEB}: updated\n`)
      expect(table()['web-app']).toEqual({ client_secret: NEW, previous_client_secret: digest(NEW) })
    })

    describe('a rotation of another secret, with a rotation.yaml from before the key', () => {
      // What a scheduled job does until `schedule install` is run again.
      const ROTATE_ANOTHER = ['rotate', 'production', '--apply', '--yes', '--secret', 'session-secret']
      const LEFT = `  ~ ${WEB}: left unchanged: the database holds a sha256 digest and this rotation.yaml has no secretStorage for the secret. `
        + 'Add `secretStorage: sha256` to its entry; if this is the copy a schedule uses, run `environment-manager schedule install production` again.\n'

      it('leaves a hashed client as it is, and says what to do', () => {
        setRotationYaml(PLAIN_YAML)
        const { code, out } = run(ROTATE_ANOTHER)
        expect(code).toBe(0)
        expect(out).toContain(LEFT)
        expect(out).not.toContain(`${WEB}: updated`)
        expect(out).toContain('Rotation complete.')
        expect(inOnePassword('web_client_secret')).toBe(NEW)
        // Both digests are where they were: the row was read, as a plaintext client is, and not written.
        expect(table()).toEqual(HASHED)
        expect(statements()).toEqual([SELECT, SELECT])
        expectNoSecret(out)

        // With the key again, the row is in sync as it is.
        setRotationYaml(ROTATION_YAML)
        expect(run(['sync', 'production']).out).toContain(`  = ${WEB}: in sync\n`)
      })

      it('still reconciles the other clients of the environment', () => {
        setRotationYaml(PLAIN_YAML)
        setOnePassword('admin_client_secret', 'new-value-of-the-admin-client')
        const { code, out } = run(ROTATE_ANOTHER)
        expect(code).toBe(0)
        expect(out).toContain(LEFT)
        expect(out).toContain('  + admin-app (admin-client-secret): updated\n')
        expect(table()).toEqual({
          'web-app': HASHED['web-app'],
          'admin-app': { client_secret: 'new-value-of-the-admin-client', previous_client_secret: ADMIN },
        })
      })

      it('a rotation of the hashed client itself stores the new secret in plaintext, as before', () => {
        setRotationYaml(PLAIN_YAML)
        const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--secret', 'web-client-secret'])
        expect(code).toBe(0)
        expect(out).toContain(`  + ${WEB}: updated\n`)
        expect(out).not.toContain('left unchanged')
        expect(table()['web-app']).toEqual({ client_secret: inOnePassword('web_client_secret'), previous_client_secret: digest(NEW) })
      })

      it('with an explicit secretStorage: plaintext, writes the plaintext over the digest, as before', () => {
        setRotationYaml(ROTATION_YAML.replace('secretStorage: sha256', 'secretStorage: plaintext'))
        const { code, out } = run(ROTATE_ANOTHER)
        expect(code).toBe(0)
        expect(out).toContain(`  + ${WEB}: updated\n`)
        expect(out).not.toContain('left unchanged')
        // The digest of the previous secret is gone: the digest of the current one took its place.
        expect(table()['web-app']).toEqual({ client_secret: NEW, previous_client_secret: digest(NEW) })

        // With the key again, the next sync hashes the row.
        setRotationYaml(ROTATION_YAML)
        expect(run(['sync', 'production', '--apply']).code).toBe(0)
        expect(table()['web-app']).toEqual({ client_secret: digest(NEW), previous_client_secret: digest(NEW) })
      })

      it('a client whose row holds no digest is updated, as before', () => {
        setRotationYaml(PLAIN_YAML)
        setTable({ 'web-app': { client_secret: OLD, previous_client_secret: null }, 'admin-app': ADMIN_ROW })
        const { code, out } = run(ROTATE_ANOTHER)
        expect(code).toBe(0)
        expect(out).toContain(`  + ${WEB}: updated\n`)
        expect(out).not.toContain('left unchanged')
        expect(table()['web-app']).toEqual({ client_secret: NEW, previous_client_secret: OLD })
      })
    })
  })

  describe('a rotation.yaml that validation refuses', () => {
    const COMMANDS = [
      ['sync', 'production', '--apply'],
      ['rotate', 'production', '--apply', '--yes'],
      ['clear-previous', 'production', 'web-client-secret', '--apply'],
      ['verify', 'production'],
      ['record', 'production', 'web-client-secret'],
    ]

    it.each([
      ['a storage mode the tool does not know', ROTATION_YAML.replace('secretStorage: sha256', 'secretStorage: bcrypt'),
        'x secret "web-client-secret": secretStorage "bcrypt" must be plaintext or sha256'],
      ['the key on a secret that is not idp-client',
        ROTATION_YAML.replace('    type: random\n', '    type: random\n    secretStorage: sha256\n'),
        'x secret "session-secret": secretStorage is only for a secret of type idp-client'],
      ['a byteLength under 16 with sha256', ROTATION_YAML.replace('secretStorage: sha256', 'secretStorage: sha256\n    byteLength: 8'),
        'x secret "web-client-secret": byteLength 8 must be a whole number of 16 or more; leave it out for 32'],
    ])('%s stops every command before anything is read or written', (_what, yaml, message) => {
      setRotationYaml(yaml)
      for (const args of COMMANDS) {
        const { code, out } = run(args, { NEON_API_KEY: '', GITHUB_TOKEN: '' })
        expect(out).toContain('config validation failed:')
        expect(out).toContain(message)
        expect(code).toBe(1)
      }
      expect(recordedCalls()).toEqual([])
      expect(table()).toEqual(HASHED)
      expect(existsSync(state)).toBe(false)
    })
  })

  it('the help of sync and of clear-previous says what hashed storage changes', () => {
    // The help is wrapped to the width of the output.
    const unwrapped = (out: string) => out.replace(/\s+/g, ' ')

    const sync = unwrapped(run(['sync', '--help']).out)
    expect(sync).toContain('for a secret with `secretStorage: sha256`, its digest as sha256:<hex>')
    expect(sync).toContain('--apply also replaces a plaintext the database still holds, in client_secret or previous_client_secret, with its digest, in place; a preview reports it as NOT HASHED.')

    const clear = unwrapped(run(['clear-previous', '--help']).out)
    expect(clear).toContain('For a secret with `secretStorage: sha256` the database holds a digest, and "holds the value" means the digest of the value 1Password has.')
  })
})
