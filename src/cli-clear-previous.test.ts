import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js')

// One database and two OIDC clients in it. `preview-client-secret` is not in
// production, and `session-secret` is not an OIDC client secret at all.
// NEON_API_KEY comes from 1Password unless the environment has it.
const ROTATION_YAML = `
toolEnv:
  NEON_API_KEY: "op://My Vault/Neon/credential"
databases:
  - name: main
    neon: { projectId: "proj-main", productionBranchId: "br-main-prod", previewBranchId: "br-main-preview", roleName: app_user }
    onePassword: { itemId: "main-item", field: "connection_string" }
secrets:
  - name: web-client-secret
    type: idp-client
    rotationIntervalDays: 90
    oidcClientId: web-app
    idpDatabase: main
    onePassword: { itemId: "oidc-item", field: "web_client_secret" }
    environments: [production]
  - name: admin-client-secret
    type: idp-client
    oidcClientId: admin-app
    idpDatabase: main
    onePassword: { itemId: "oidc-item", field: "admin_client_secret" }
    environments: [production]
  - name: preview-client-secret
    type: idp-client
    oidcClientId: preview-app
    idpDatabase: main
    onePassword: { itemId: "oidc-item", field: "preview_client_secret" }
    environments: [preview]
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

// A stand-in for `op` in the only PATH directory. It keeps each field in a
// file of EM_TEST_OP: `item edit` writes it and `item get` reads it back, as
// 1Password would. The value of an edit is left out of the record of calls.
const OP_STUB = `#!/bin/sh
case "$1 $2" in
  "item edit")
    printf 'op item edit %s %s\\n' "$3" "\${4%%=*}" >> "$EM_TEST_CALLS"
    if [ -n "$EM_TEST_OP_EDIT_FAILS" ]; then echo "op: the item cannot be edited" >&2; exit 1; fi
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

// Loaded before the CLI. fetch answers as the Neon API would. The `pg` client
// is replaced by one that keeps the oidc_clients table in the JSON file
// EM_TEST_DB and understands the three statements the tool sends, so nothing
// here can reach a real service. EM_TEST_PG_FAILS makes a statement that
// starts with it fail.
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
    if (sql === 'SELECT client_secret FROM oidc_clients WHERE client_id = $1') {
      const row = table[params[0]]
      return { rows: row ? [{ client_secret: row.client_secret }] : [], rowCount: row ? 1 : 0 }
    }
    if (sql === 'UPDATE oidc_clients SET previous_client_secret = client_secret, client_secret = $1, updated_at = NOW() WHERE client_id = $2') {
      const row = table[params[1]]
      if (!row) return { rowCount: 0 }
      row.previous_client_secret = row.client_secret
      row.client_secret = params[0]
      save(table)
      return { rowCount: 1 }
    }
    if (sql === 'UPDATE oidc_clients SET previous_client_secret = NULL, updated_at = NOW() WHERE client_id = $1') {
      const row = table[params[0]]
      if (!row) return { rowCount: 0 }
      row.previous_client_secret = null
      save(table)
      return { rowCount: 1 }
    }
    throw new Error('a statement the stand-in does not know: ' + sql)
  }
}
`

const SELECT = 'pg SELECT client_secret FROM oidc_clients WHERE client_id = $1'
const UPDATE = 'pg UPDATE oidc_clients SET previous_client_secret = client_secret, client_secret = $1, updated_at = NOW() WHERE client_id = $2'
const CLEAR = 'pg UPDATE oidc_clients SET previous_client_secret = NULL, updated_at = NOW() WHERE client_id = $1'

const CLEAR_COMMAND = 'environment-manager clear-previous production web-client-secret --apply'
const KEPT_NOTE = `The old value was kept as previous_client_secret: a provider that checks both columns still accepts it. To clear it: ${CLEAR_COMMAND}`

type Row = { client_secret: string; previous_client_secret: string | null }
type Table = Record<string, Row>

describe('clearing the previous OIDC client secret', () => {
  let repo: string
  let calls: string
  let state: string
  let db: string
  let op: string

  /**
   * Runs the CLI away from a terminal, with the tool's own credentials in the
   * environment. With NO_CREDENTIALS in `extra`, a run that loads them asks
   * `op` for NEON_API_KEY, which shows in the record of calls.
   */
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

  /** An empty variable counts as one that is not set. */
  const NO_CREDENTIALS = { NEON_API_KEY: '', GITHUB_TOKEN: '' }
  const CREDENTIAL_READ = 'op read op://My Vault/Neon/credential'

  const databaseCalls = () => recordedCalls().filter((c) => c.startsWith('pg '))
  const table = (): Table => JSON.parse(readFileSync(db, 'utf-8'))
  const setTable = (rows: Table) => writeFileSync(db, JSON.stringify(rows))
  /** What 1Password holds for a field of the OIDC item. */
  const inOnePassword = (field: string) => readFileSync(join(op, `oidc-item.${field}`), 'utf-8').trim()
  const setOnePassword = (field: string, value: string) => writeFileSync(join(op, `oidc-item.${field}`), `${value}\n`)

  /** The state after a rotation and its sync: the database has the new value, and still the old one beside it. */
  const SYNCED: Table = {
    'web-app': { client_secret: NEW, previous_client_secret: OLD },
    'admin-app': { client_secret: ADMIN, previous_client_secret: ADMIN_OLD },
  }
  /** 1Password has a new value that the database has not been given yet. */
  const DRIFTED: Table = {
    'web-app': { client_secret: OLD, previous_client_secret: null },
    'admin-app': { client_secret: ADMIN, previous_client_secret: ADMIN_OLD },
  }

  /** No output ever shows a client secret, old or new, or the database password. */
  function expectNoSecret(out: string): void {
    for (const value of [OLD, NEW, ADMIN, ADMIN_OLD, 'db-password', inOnePassword('web_client_secret')]) {
      expect(out).not.toContain(value)
    }
  }

  /** The database is as it was, and no statement that writes was sent. */
  function expectUntouched(before: Table): void {
    expect(table()).toEqual(before)
    expect(databaseCalls().filter((c) => c.startsWith('pg UPDATE'))).toEqual([])
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'em-clear-'))
    calls = join(repo, 'calls.log')
    state = join(repo, 'state.json')
    db = join(repo, 'oidc_clients.json')
    op = join(repo, 'op-items')
    mkdirSync(join(repo, '.environment-manager'))
    writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), ROTATION_YAML)
    writeFileSync(join(repo, 'stubs.mjs'), STUBS)
    mkdirSync(op)
    setOnePassword('web_client_secret', NEW)
    setOnePassword('admin_client_secret', ADMIN)
    setTable(SYNCED)
    mkdirSync(join(repo, 'bin'))
    writeFileSync(join(repo, 'bin', 'op'), OP_STUB)
    for (const tool of ['gh', 'osascript']) writeFileSync(join(repo, 'bin', tool), TOOL_STUB(tool))
    for (const tool of ['op', 'gh', 'osascript']) chmodSync(join(repo, 'bin', tool), 0o755)
  })

  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  describe('clear-previous <env> <secret>', () => {
    it('previews: says what --apply would clear, and writes nothing', () => {
      const { code, out } = run(['clear-previous', 'production', 'web-client-secret'])
      expect(code).toBe(0)
      expect(out).toContain('[DRY RUN] web-app (web-client-secret): the database holds the value 1Password has, so --apply would clear previous_client_secret in production.')
      expect(out).toContain('Clients that still use the old value stop authenticating once it is cleared.')
      expectUntouched(SYNCED)
      expect(databaseCalls()).toEqual([SELECT])
      expect(recordedCalls().filter((c) => c.startsWith('op item edit'))).toEqual([])
      expect(existsSync(state)).toBe(false)
      expectNoSecret(out)
    })

    it('--apply sets previous_client_secret to NULL and leaves client_secret as it is', () => {
      const { code, out } = run(['clear-previous', 'production', 'web-client-secret', '--apply'])
      expect(code).toBe(0)
      expect(out).toContain('- web-app (web-client-secret): previous client secret cleared in production; the old value no longer works')
      expect(table()['web-app']).toEqual({ client_secret: NEW, previous_client_secret: null })
      expect(databaseCalls()).toEqual([SELECT, CLEAR])
      expectNoSecret(out)
      // That client only, and nothing in 1Password or in the rotation history.
      expect(table()['admin-app']).toEqual(SYNCED['admin-app'])
      expect(inOnePassword('web_client_secret')).toBe(NEW)
      expect(recordedCalls().filter((c) => c.startsWith('op item edit'))).toEqual([])
      expect(existsSync(state)).toBe(false)
    })

    it('reads the database of the environment: the branch and the 1Password field of preview', () => {
      setOnePassword('preview_client_secret_preview', 'value-of-the-preview-client')
      setTable({ 'preview-app': { client_secret: 'value-of-the-preview-client', previous_client_secret: 'older' } })
      const { code } = run(['clear-previous', 'preview', 'preview-client-secret', '--apply'])
      expect(code).toBe(0)
      expect(table()['preview-app']).toEqual({ client_secret: 'value-of-the-preview-client', previous_client_secret: null })
      expect(recordedCalls().find((c) => c.startsWith('fetch '))).toContain('branch_id=br-main-preview')
      expect(recordedCalls()).toContain('op item get oidc-item --fields label=preview_client_secret_preview --reveal')
    })

    describe('exits 1 and touches nothing', () => {
      // Refused from rotation.yaml alone: nothing was started or contacted.
      it.each([
        ['a name rotation.yaml does not define', ['production', 'web-client'],
          '"web-client" is not a secret in rotation.yaml (idp-client secrets: web-client-secret, admin-client-secret, preview-client-secret)'],
        ['a secret that is not idp-client', ['production', 'session-secret'],
          '"session-secret" is a random secret: only an idp-client secret has a previous client secret'],
        ['a secret that is not in that environment', ['preview', 'web-client-secret'],
          '"web-client-secret" is not in the environment "preview" (its environments: production)'],
        ['an environment rotation.yaml does not use', ['prod', 'web-client-secret'],
          '"prod" is not an environment in rotation.yaml (environments: production, preview)'],
      ])('for %s, before any credential is read', (_what, args, message) => {
        // No NEON_API_KEY in the environment: a run that got as far as its credentials would ask op for it.
        const { code, out } = run(['clear-previous', ...args, '--apply'], NO_CREDENTIALS)
        expect(out).toContain(`Error: ${message}`)
        expect(code).toBe(1)
        expect(recordedCalls()).toEqual([])
        expect(table()).toEqual(SYNCED)
      })

      it('for a rotation.yaml that is not valid, before any credential is read', () => {
        writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), ROTATION_YAML.replace('NEON_API_KEY:', 'PGSSLMODE:'))
        const { code, out } = run(['clear-previous', 'production', 'web-client-secret', '--apply'], NO_CREDENTIALS)
        expect(out).toContain('Error: config validation failed:')
        expect(code).toBe(1)
        expect(recordedCalls()).toEqual([])
        expect(table()).toEqual(SYNCED)
      })

      it('without NEON_API_KEY: a name it accepts is what makes it read its credentials', () => {
        // The stand-in for op answers nothing, so the key is still missing.
        const { code, out } = run(['clear-previous', 'production', 'web-client-secret', '--apply'], NO_CREDENTIALS)
        expect(recordedCalls()).toEqual([CREDENTIAL_READ])
        expect(out).toContain('NEON_API_KEY is required')
        expect(code).toBe(1)
        expect(table()).toEqual(SYNCED)
      })

      it('for a client that is missing from the database', () => {
        setTable({ 'admin-app': SYNCED['admin-app'] })
        const { code, out } = run(['clear-previous', 'production', 'web-client-secret', '--apply'])
        expect(out).toContain('Error: web-app (web-client-secret): oidc client "web-app" not found in database')
        expect(out).toContain('Nothing was cleared.')
        expect(code).toBe(1)
        expectUntouched({ 'admin-app': SYNCED['admin-app'] })
      })

      it('when the database refuses the statement, as a column that does not allow NULL would', () => {
        const { code, out } = run(['clear-previous', 'production', 'web-client-secret', '--apply'], {
          EM_TEST_PG_FAILS: 'UPDATE oidc_clients SET previous_client_secret = NULL',
        })
        expect(out).toContain('Error: web-app (web-client-secret): database operation failed: Error: the database refused the statement')
        expect(out).toContain('Nothing was cleared.')
        expect(code).toBe(1)
        expect(table()).toEqual(SYNCED)
      })
    })

    it('on drift it clears nothing and says to sync first; after that sync it clears', () => {
      setTable(DRIFTED)
      const refused = run(['clear-previous', 'production', 'web-client-secret', '--apply'])
      expect(refused.out).toContain('Error: web-app (web-client-secret): the client_secret in the database is not the value 1Password holds (drift), so the new value is not in place.')
      expect(refused.out).toContain('Nothing was cleared. Run `environment-manager sync production --apply` first, then this command again.')
      expect(refused.code).toBe(1)
      expectUntouched(DRIFTED)
      expectNoSecret(refused.out)

      expect(run(['sync', 'production', '--apply']).code).toBe(0)
      expect(table()['web-app']).toEqual({ client_secret: NEW, previous_client_secret: OLD })

      expect(run(['clear-previous', 'production', 'web-client-secret', '--apply']).code).toBe(0)
      expect(table()['web-app']).toEqual({ client_secret: NEW, previous_client_secret: null })
    })
  })

  describe('the line after an update', () => {
    it('sync --apply says that the old value was kept, and names the command that clears it', () => {
      setTable(DRIFTED)
      const { code, out } = run(['sync', 'production', '--apply'])
      expect(code).toBe(0)
      expect(out).toContain(`  + web-app (web-client-secret): updated\n    ${KEPT_NOTE}\n`)
      // The update itself clears nothing.
      expect(table()['web-app']).toEqual({ client_secret: NEW, previous_client_secret: OLD })
      // Once for each client that was updated, and not for one that was in sync.
      expect(out.match(/The old value was kept/g)).toHaveLength(1)
      expect(out).toContain('  = admin-app (admin-client-secret): in sync\n')
      expect(out).not.toContain('clear-previous production admin-client-secret')
      expectNoSecret(out)
    })

    it('is not printed by a sync preview, which updates nothing', () => {
      setTable(DRIFTED)
      const { out } = run(['sync', 'production'])
      expect(out).toContain('! web-app (web-client-secret): DRIFT (db != 1password)')
      expect(out).not.toContain('The old value was kept')
      expectUntouched(DRIFTED)
    })

    it('rotate --apply prints it for the client it updated, and keeps the old value as before', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--secret', 'web-client-secret'])
      expect(code).toBe(0)
      expect(out).toContain(`  + web-app (web-client-secret): updated\n    ${KEPT_NOTE}\n`)
      const rotated = inOnePassword('web_client_secret')
      expect(rotated).toMatch(/^[0-9a-f]{64}$/)
      expect(table()['web-app']).toEqual({ client_secret: rotated, previous_client_secret: NEW })
      // Without --clear-previous a rotation never clears.
      expect(databaseCalls()).not.toContain(CLEAR)
      expect(out).not.toContain('Then clear the previous client secret')
      expectNoSecret(out)
    })
  })

  describe('rotate --clear-previous', () => {
    const ONE_STEP = ['rotate', 'production', '--apply', '--yes', '--secret', 'web-client-secret', '--clear-previous']
    const notification = () => recordedCalls().find((c) => c.startsWith('osascript '))

    it('rotates the secret, writes it to the database, then clears the previous one', () => {
      const { code, out } = run([...ONE_STEP, '--notify'])
      expect(code).toBe(0)
      const rotated = inOnePassword('web_client_secret')
      expect(rotated).toMatch(/^[0-9a-f]{64}$/)
      expect(table()['web-app']).toEqual({ client_secret: rotated, previous_client_secret: null })
      expect(out).toContain('  + web-app (web-client-secret): updated\n')
      expect(out).toContain('  - web-app (web-client-secret): previous client secret cleared; the old value no longer works')
      // The clear comes after the update, and only once the row was read back in sync.
      expect(databaseCalls().filter((c) => c !== SELECT)).toEqual([UPDATE, CLEAR])
      expect(databaseCalls().slice(-2)).toEqual([SELECT, CLEAR])
      expect(Object.keys(JSON.parse(readFileSync(state, 'utf-8')).lastRotated)).toEqual(['production/web-client-secret'])
      expectNoSecret(out)

      // The list shown before it rotates names the pending clear.
      const list = out.slice(out.indexOf('About to rotate in production:'), out.indexOf('Rotation Summary'))
      expect(list).toMatch(/^ {2}web-client-secret {2}secret \(idp-client\)$/m)
      expect(list).toContain('Then clear the previous client secret of web-app (web-client-secret): clients that still use the old value stop authenticating.')

      // The client it clears needs no line that names clear-previous, and no other client is cleared.
      expect(out).not.toContain('The old value was kept')
      expect(out).not.toContain(CLEAR_COMMAND)
      expect(table()['admin-app']).toEqual(SYNCED['admin-app'])

      // The notifier is only started on macOS.
      if (process.platform === 'darwin') {
        expect(notification()).toContain('Rotated in production: web-client-secret. The previous client secret of web-client-secret was cleared')
      }
    })

    it('with --due, when the secret is due: it is rotated and cleared as without --due', () => {
      const { code, out } = run([...ONE_STEP, '--due'])
      expect(code).toBe(0)
      expect(out).toContain('due in production: web-client-secret')
      expect(out).not.toContain('is not due in production')
      expect(table()['web-app']).toEqual({ client_secret: inOnePassword('web_client_secret'), previous_client_secret: null })
      expect(inOnePassword('web_client_secret')).not.toBe(NEW)
    })

    it('away from a terminal without --yes: lists the rotation and the pending clear, and does neither', () => {
      const { code, out } = run(ONE_STEP.filter((a) => a !== '--yes'))
      expect(code).toBe(1)
      expect(out).toContain('About to rotate in production:')
      expect(out).toContain('Then clear the previous client secret of web-app (web-client-secret)')
      expect(out).toContain('Add --yes to rotate without the question.')
      expect(recordedCalls()).toEqual([])
      expect(table()).toEqual(SYNCED)
      expect(inOnePassword('web_client_secret')).toBe(NEW)
    })

    it('a preview says what --apply would clear, and reads and writes nothing', () => {
      const { code, out } = run(['rotate', 'production', '--secret', 'web-client-secret', '--clear-previous'])
      expect(code).toBe(0)
      expect(out).toMatch(/^~ web-client-secret\/production\s+dry-run$/m)
      expect(out).toContain('--clear-previous: with --apply, the previous client secret of web-app (web-client-secret) is cleared once the new value is in the database.')
      expect(recordedCalls()).toEqual([])
      expect(table()).toEqual(SYNCED)
    })

    describe('is refused before anything is rotated', () => {
      it.each([
        ['with --skip-sync', [...ONE_STEP, '--skip-sync'], '--clear-previous cannot be combined with --skip-sync'],
        ['without --secret', ['rotate', 'production', '--apply', '--yes', '--mode', 'secrets', '--clear-previous'], '--clear-previous needs --secret <name>'],
        ['for a secret that is not idp-client', ['rotate', 'production', '--apply', '--yes', '--secret', 'session-secret', '--clear-previous'],
          '"session-secret" is a random secret: only an idp-client secret has a previous client secret'],
      ])('%s', (_what, args, message) => {
        // Before any credential is read, too: nothing asks op for NEON_API_KEY.
        const { code, out } = run(args, NO_CREDENTIALS)
        expect(out).toContain(`Rotation failed: ${message}`)
        expect(out).toContain('No previous client secret was cleared.')
        expect(code).toBe(1)
        expect(out).not.toContain('Rotation Summary')
        expect(recordedCalls()).toEqual([])
        expect(table()).toEqual(SYNCED)
        expect(inOnePassword('web_client_secret')).toBe(NEW)
      })
    })

    describe('clears nothing', () => {
      it('when the rotation failed: the database keeps both of its values', () => {
        const { code, out } = run(ONE_STEP, { EM_TEST_OP_EDIT_FAILS: '1' })
        expect(code).toBe(1)
        expect(out).toContain('Rotation failed: Failed to write field web_client_secret of 1Password item oidc-item')
        expect(out).toContain('No previous client secret was cleared.')
        expect(databaseCalls()).toEqual([])
        expect(table()).toEqual(SYNCED)
        expect(existsSync(state)).toBe(false)
        expectNoSecret(out)
      })

      it('when the reconcile could not update the client', () => {
        const { code, out } = run(ONE_STEP, { EM_TEST_PG_FAILS: 'UPDATE oidc_clients SET previous_client_secret = client_secret' })
        expect(code).toBe(1)
        expect(out).toContain('x web-app (web-client-secret): error — database operation failed')
        expect(out).toContain('x web-app (web-client-secret): previous client secret NOT cleared: the new value did not reach the database')
        expect(out).toContain(`Run \`environment-manager sync production --apply\` to write the new value, then \`${CLEAR_COMMAND}\``)
        // The old value is still the one the database accepts, and its previous one is still there.
        expect(table()).toEqual(SYNCED)
        expect(databaseCalls()).not.toContain(CLEAR)
        expectNoSecret(out)
      })

      it('with --due, when the secret is not due: it is not rotated either', () => {
        writeFileSync(state, JSON.stringify({ lastRotated: { 'production/web-client-secret': new Date().toISOString() } }))
        const { code, out } = run([...ONE_STEP, '--due'])
        expect(code).toBe(0)
        expect(out).toContain('nothing due for rotation in production')
        // It exits 0 without what the flag asked for, so it says so.
        expect(out).toContain('--clear-previous: web-client-secret is not due in production, so it is not rotated and its previous client secret is not cleared. Leave out --due to rotate it now.')
        expect(out).not.toContain('Then clear the previous client secret')
        expect(recordedCalls()).toEqual([])
        expect(table()).toEqual(SYNCED)
        expect(inOnePassword('web_client_secret')).toBe(NEW)
      })

    })

    it('exits 1 when the clear itself fails: the rotation is done, and the old value is still there', () => {
      const { code, out } = run([...ONE_STEP, '--notify'], { EM_TEST_PG_FAILS: 'UPDATE oidc_clients SET previous_client_secret = NULL' })
      expect(code).toBe(1)
      const rotated = inOnePassword('web_client_secret')
      expect(table()['web-app']).toEqual({ client_secret: rotated, previous_client_secret: NEW })
      expect(out).toContain('x web-app (web-client-secret): previous client secret NOT cleared: database operation failed')
      expect(out).toContain(`The old value may still work. To try again: \`${CLEAR_COMMAND}\``)
      expect(out).not.toContain('sync production --apply')
      // What was rotated is recorded, so a retry does not rotate it again.
      expect(Object.keys(JSON.parse(readFileSync(state, 'utf-8')).lastRotated)).toEqual(['production/web-client-secret'])
      expectNoSecret(out)
      if (process.platform === 'darwin') {
        expect(notification()).toContain('The previous client secret of web-client-secret was NOT cleared: see the log')
      }
    })
  })

  it('the help lists the command, says what it clears and when it refuses, and documents rotate --clear-previous', () => {
    // The help is wrapped to the width of the output.
    const unwrapped = (out: string) => out.replace(/\s+/g, ' ')

    const all = unwrapped(run(['--help']).out)
    expect(all).toContain('clear-previous [options] <env> <secret>')
    expect(all).toContain('Clear the previous OIDC client secret that a rotation kept in the database, so the old value stops working (preview unless --apply)')

    const command = unwrapped(run(['clear-previous', '--help']).out)
    expect(command).toContain('--apply Actually clear (default is dry-run)')
    expect(command).toContain('sets that column to NULL and leaves client_secret alone')
    expect(command).toContain('On drift it clears nothing: run `sync <env> --apply` first')
    expect(command).toContain('rotate <env> --apply --secret <secret> --clear-previous')

    const rotate = unwrapped(run(['rotate', '--help']).out)
    expect(rotate).toContain('--clear-previous With --secret <name>, an idp-client secret: once its new value is in the database, clear the previous one, so the old value stops working. Not with --skip-sync')
  })
})
