import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js')

// The token the `op` stand-in hands out. It must reach 1Password and nothing else.
const TOKEN = 'ops_token_that_must_stay_out'

/** rotation.yaml as it was before this record existed: one op-service-account entry, no new key. */
const config = (expiresIn = '90d'): string => `secrets:
  - name: op-token
    type: op-service-account
    rotationIntervalDays: 60
    opServiceAccount:
      accountName: my-app-automation
      vault: My Vault
      permissions: read_items
      expiresIn: ${expiresIn}
    onePassword: { itemId: "Service account", field: "credential" }
    environments: [production]
`

// Stand-ins that record what the CLI reaches for. `op`, `gh` and `osascript`
// are scripts in the only PATH directory; `op` answers with the token when an
// account is created. fetch is replaced before the CLI loads by one that
// records the request and fails: no entry here has a GitHub target, so a
// request is a mistake, and it cannot reach a real service.
const TOOL_STUB = (tool: string) => `#!/bin/sh
printf '${tool} %s\\n' "$*" >> "$EM_TEST_CALLS"
case "${tool} $*" in
  "op service-account create "*) echo ${TOKEN} ;;
  "op item get "*) echo ${TOKEN} ;;
esac
`
const FETCH_STUB = `
import { appendFileSync } from 'node:fs'
globalThis.fetch = async (url, init = {}) => {
  appendFileSync(process.env.EM_TEST_CALLS, \`fetch \${init.method ?? 'GET'} \${url}\\n\`)
  throw new Error('no network in tests')
}
`

const DAY = 24 * 60 * 60 * 1000
const NAME = /^my-app-automation-\d{8}T\d{6}Z(-\d+)?$/

interface Recorded {
  env: string
  secret: string
  accountName: string
  createdAt: string
  expiresIn: string
  expiresAt: string | null
  revokedAt?: string
}

describe('superseded 1Password service accounts', () => {
  let repo: string
  let calls: string
  let state: string
  let record: string

  function run(args: string[], extra: Record<string, string> = {}): { code: number; out: string } {
    const env: Record<string, string> = {
      PATH: join(repo, 'bin'),
      // Whatever a command would keep in the home directory stays in the temporary one.
      HOME: repo,
      EM_STATE_FILE: state,
      EM_DATA_HOME: join(repo, 'data'),
      EM_TEST_CALLS: calls,
      GITHUB_TOKEN: 'x',
      ...extra,
    }
    // Both streams, also for a run that exits 0: a warning goes to stderr.
    const done = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(join(repo, 'fetch-stub.mjs')).href, CLI_PATH, ...args],
      { cwd: repo, encoding: 'utf-8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, killSignal: 'SIGKILL' },
    )
    // A CLI that hangs is stopped and fails the test here: vitest's own timer cannot fire during a synchronous spawn.
    if ((done.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
      throw new Error(`environment-manager ${args.join(' ')} did not exit within 15 s and was stopped`)
    }
    return { code: done.status ?? 1, out: `${done.stdout}${done.stderr}` }
  }

  const rotate = (...more: string[]) => run(['rotate', 'production', '--apply', '--yes', ...more])

  function useConfig(yaml: string): void {
    writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), yaml)
  }

  /** Every call to op, gh, osascript or the network, in order. */
  function recordedCalls(): string[] {
    return existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n') : []
  }

  /** The names `op service-account create` was given, in order. */
  const createdNames = (): string[] => recordedCalls()
    .filter((c) => c.startsWith('op service-account create '))
    .map((c) => c.slice('op service-account create '.length, c.indexOf(' --expires-in=')))

  const recorded = (): Recorded[] => JSON.parse(readFileSync(record, 'utf-8')).accounts

  /** Puts accounts on record as if earlier rotations had made them, `daysAgo` days ago each, valid for 90 days. */
  function putOnRecord(...accounts: Array<Partial<Recorded> & { accountName: string; daysAgo: number }>): void {
    writeFileSync(record, JSON.stringify({
      accounts: accounts.map(({ daysAgo, ...account }) => ({
        env: 'production',
        secret: 'op-token',
        createdAt: new Date(Date.now() - daysAgo * DAY).toISOString(),
        expiresIn: '90d',
        expiresAt: new Date(Date.now() + (90 - daysAgo) * DAY).toISOString(),
        ...account,
      })),
    }))
  }

  const day = (iso: string): string => iso.slice(0, 10)

  beforeEach(() => {
    // One level down, so that approved.json has a directory of its own to be in.
    repo = join(mkdtempSync(join(tmpdir(), 'em-superseded-')), 'config')
    mkdirSync(repo)
    calls = join(repo, 'calls.log')
    state = join(repo, 'state.json')
    // Beside the rotation history, which EM_STATE_FILE places.
    record = join(repo, 'service-accounts.json')
    mkdirSync(join(repo, '.environment-manager'))
    writeFileSync(join(repo, 'fetch-stub.mjs'), FETCH_STUB)
    mkdirSync(join(repo, 'bin'))
    for (const tool of ['op', 'gh', 'osascript']) {
      writeFileSync(join(repo, 'bin', tool), TOOL_STUB(tool))
      chmodSync(join(repo, 'bin', tool), 0o755)
    }
    useConfig(config())
  })

  afterEach(() => rmSync(dirname(repo), { recursive: true, force: true }))

  it('two rotations of one secret create accounts with different names, with rotation.yaml unchanged', () => {
    const first = rotate()
    const second = rotate()

    expect(first.code).toBe(0)
    expect(second.code).toBe(0)
    const names = createdNames()
    expect(names).toHaveLength(2)
    expect(names[0]).toMatch(NAME)
    expect(names[1]).toMatch(NAME)
    expect(names[1]).not.toBe(names[0])
    // The rest of the call is what it was.
    expect(recordedCalls()[0]).toBe(`op service-account create ${names[0]} --expires-in=90d --vault=My Vault:read_items --raw`)
    expect(first.out).toContain(`[rotate] Creating new 1Password service account "${names[0]}"...`)
  })

  it('records each creation with name, creation time and expiry, in a file of mode 0600 that has no token', () => {
    const before = Date.now()
    rotate()
    rotate()

    expect(statSync(record).mode & 0o777).toBe(0o600)
    const accounts = recorded()
    expect(accounts.map((a) => a.accountName)).toEqual(createdNames())
    for (const account of accounts) {
      expect(Object.keys(account)).toEqual(['env', 'secret', 'accountName', 'createdAt', 'expiresIn', 'expiresAt'])
      expect(account).toMatchObject({ env: 'production', secret: 'op-token', expiresIn: '90d' })
      expect(Date.parse(account.createdAt)).toBeGreaterThanOrEqual(before)
      expect(Date.parse(account.createdAt)).toBeLessThanOrEqual(Date.now())
      expect(Date.parse(account.expiresAt!) - Date.parse(account.createdAt)).toBe(90 * DAY)
    }
    expect(readFileSync(record, 'utf-8')).not.toContain(TOKEN)
    // The rotation history is a file of its own, with the keys it had.
    expect(Object.keys(JSON.parse(readFileSync(state, 'utf-8')))).toEqual(['lastRotated'])
  })

  it('the first recorded rotation has no earlier record: it names the configured accountName', () => {
    const { code, out } = rotate()

    expect(code).toBe(0)
    const [name] = createdNames()
    expect(out).toContain(`1Password service account of op-token: created ${name} (expires ${day(recorded()[0].expiresAt!)}).`)
    expect(out).toContain('  ! No earlier account of op-token is on record for production. If there is one, its name is or begins with "my-app-automation",')
    expect(out).toContain('    and it still works until it expires: revoke it on 1Password.com.')
    expect(out).not.toContain('Superseded 1Password service accounts')
    expect(out).not.toContain(TOKEN)
  })

  it('a later rotation names the account it replaces, its expiry, and that it must be revoked on 1Password.com', () => {
    rotate()
    const { code, out } = rotate()

    expect(code).toBe(0)
    const [old, fresh] = recorded()
    expect(out).toContain(`1Password service account of op-token: created ${fresh.accountName} (expires ${day(fresh.expiresAt!)}).`)
    expect(out).toContain(`  ! It replaces ${old.accountName}, which still works: expires ${day(old.expiresAt!)}.`)
    expect(out).toContain(`    Revoke it on 1Password.com, then run \`environment-manager mark-revoked production op-token ${old.accountName}\`.`)
    // Said once: the list of earlier accounts does not repeat the one just named.
    // (Not followed by `-`: in the same second, the new name is the old one and `-2`.)
    expect(out.match(new RegExp(`${old.accountName}(?!-)`, 'g'))).toHaveLength(2)
    expect(out).not.toContain('Superseded 1Password service accounts')
    expect(out).not.toContain('No earlier account')
    expect(out).not.toContain(TOKEN)
  })

  it('a third rotation names the second account, and lists the first, which nobody revoked', () => {
    rotate()
    rotate()
    const { out } = rotate()

    const [first, second] = recorded()
    expect(out).toContain(`  ! It replaces ${second.accountName}, which still works`)
    expect(out).toContain('Superseded 1Password service accounts, still valid:')
    expect(out).toContain(`  ! ${first.accountName} (op-token): expires ${day(first.expiresAt!)}`)
    expect(out).not.toContain(`  ! ${second.accountName} (op-token)`)
  })

  describe('with one account superseded', () => {
    const OLD = 'my-app-automation-20261101T100000Z'
    const CURRENT = 'my-app-automation-20261201T100000Z'
    const LIST = 'Superseded 1Password service accounts, still valid:'
    let oldLine: string

    beforeEach(() => {
      putOnRecord({ accountName: OLD, daysAgo: 33 }, { accountName: CURRENT, daysAgo: 3 })
      oldLine = `  ! ${OLD} (op-token): expires ${day(recorded()[0].expiresAt!)}`
      // Rotated three days ago: nothing is due.
      writeFileSync(state, JSON.stringify({ lastRotated: { 'production/op-token': new Date(Date.now() - 3 * DAY).toISOString() } }))
    })

    it('sync lists it beside the overdue warnings, and not the account in use', () => {
      for (const args of [['sync', 'production'], ['sync', 'production', '--apply']]) {
        const { code, out } = run(args)

        expect(code).toBe(0)
        expect(out).toContain(LIST)
        expect(out).toContain(oldLine)
        expect(out).toContain('  Revoke each on 1Password.com, then run `environment-manager mark-revoked production <secret> <account-name>` to take it off this list.')
        expect(out).not.toContain(CURRENT)
      }
    })

    it('rotate lists it: in a preview, and in a run with nothing due', () => {
      const preview = run(['rotate', 'production'])
      expect(preview.code).toBe(0)
      expect(preview.out).toContain(LIST)
      expect(preview.out).toContain(oldLine)

      const nothingDue = rotate('--due')
      expect(nothingDue.code).toBe(0)
      expect(nothingDue.out).toContain('nothing due for rotation in production')
      expect(nothingDue.out).toContain(oldLine)
      // Neither created an account or wrote the record.
      expect(createdNames()).toEqual([])
      expect(recorded().map((a) => a.accountName)).toEqual([OLD, CURRENT])
    })

    // `schedule` is for macOS. PATH holds no launchctl, so the agent counts as not loaded, and HOME is the temporary directory.
    it.runIf(process.platform === 'darwin')('schedule status lists it after the intervals, and not the account in use', () => {
      const { code, out } = run(['schedule', 'status', 'production'])

      expect(code).toBe(0)
      expect(out).toContain('    op-token: every 60d, last ')
      expect(out).toContain(`  ${LIST}`)
      expect(out).toContain(`  ${oldLine}`)
      expect(out.indexOf(LIST)).toBeGreaterThan(out.indexOf('  intervals:'))
      expect(out).not.toContain(CURRENT)
      expect(recordedCalls()).toEqual([])
    })

    it('rotate --apply lists it under the account the rotation replaced', () => {
      const { code, out } = rotate()

      expect(code).toBe(0)
      expect(out).toContain(`  ! It replaces ${CURRENT}, which still works`)
      expect(out).toContain(oldLine)
      expect(out.indexOf(oldLine)).toBeGreaterThan(out.indexOf(`It replaces ${CURRENT}`))
    })

    it('stays listed until mark-revoked is run for it, which never runs op', () => {
      const marked = run(['mark-revoked', 'production', 'op-token', OLD])

      expect(marked.code).toBe(0)
      expect(marked.out).toContain(`Marked ${OLD} (op-token, production) as revoked: it is off the list of superseded accounts.`)
      expect(marked.out).toContain('Nothing was revoked or checked with 1Password')
      // Not op, not gh, nothing: the command only edits the record.
      expect(recordedCalls()).toEqual([])
      expect(recorded()[0].revokedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
      expect(recorded()[1].revokedAt).toBeUndefined()
      expect(statSync(record).mode & 0o777).toBe(0o600)

      const sync = run(['sync', 'production'])
      expect(sync.code).toBe(0)
      expect(sync.out).not.toContain(LIST)
      expect(sync.out).not.toContain(OLD)

      // The next rotation replaces CURRENT and has nothing older to list.
      const next = rotate()
      expect(next.out).toContain(`  ! It replaces ${CURRENT}, which still works`)
      expect(next.out).not.toContain(OLD)
    })

    it('mark-revoked a second time changes nothing and says when it was marked', () => {
      run(['mark-revoked', 'production', 'op-token', OLD])
      const before = readFileSync(record, 'utf-8')

      const again = run(['mark-revoked', 'production', 'op-token', OLD])

      expect(again.code).toBe(0)
      expect(again.out).toContain(`${OLD} (op-token, production) was already marked as revoked, on ${day(recorded()[0].revokedAt!)}.`)
      expect(readFileSync(record, 'utf-8')).toBe(before)
    })

    it('mark-revoked exits 1 and changes nothing for an account that is not on record', () => {
      const before = readFileSync(record, 'utf-8')

      const wrongName = run(['mark-revoked', 'production', 'op-token', 'my-app-automation'])
      expect(wrongName.code).toBe(1)
      expect(wrongName.out).toContain('Error: no service account "my-app-automation" is on record for op-token in production.')
      expect(wrongName.out).toContain(`On record for op-token in production: ${OLD}, ${CURRENT}`)
      expect(wrongName.out).toContain('Nothing was changed.')

      const wrongEnv = run(['mark-revoked', 'preview', 'op-token', OLD])
      expect(wrongEnv.code).toBe(1)
      expect(wrongEnv.out).toContain('Nothing is on record for op-token in preview')

      expect(readFileSync(record, 'utf-8')).toBe(before)
      expect(recordedCalls()).toEqual([])
    })

    it('mark-revoked needs no rotation.yaml: the secret may be gone from it', () => {
      rmSync(join(repo, '.environment-manager'), { recursive: true })

      const { code } = run(['mark-revoked', 'production', 'op-token', OLD])

      expect(code).toBe(0)
      expect(recorded()[0].revokedAt).toBeDefined()
      expect(recordedCalls()).toEqual([])
    })

    it('is no longer listed once it has expired, and the rotation says so', () => {
      putOnRecord({ accountName: OLD, daysAgo: 91 }, { accountName: CURRENT, daysAgo: 3 })

      const sync = run(['sync', 'production'])
      expect(sync.code).toBe(0)
      expect(sync.out).not.toContain(LIST)
      expect(sync.out).not.toContain(OLD)

      // An expired account that a rotation replaces needs no revoking.
      putOnRecord({ accountName: OLD, daysAgo: 91 })
      const { code, out } = rotate()
      expect(code).toBe(0)
      expect(out).toContain(`  = It replaces ${OLD}, which expired on ${day(recorded()[0].expiresAt!)}.`)
      expect(out).not.toContain('Revoke')
    })
  })

  it('shows an expiresIn it cannot parse as written, and keeps the account listed', () => {
    useConfig(config('3 months'))
    rotate()
    const { code, out } = rotate()

    expect(code).toBe(0)
    expect(recordedCalls()[0]).toContain('--expires-in=3 months ')
    const [old, fresh] = recorded()
    expect(old).toMatchObject({ expiresIn: '3 months', expiresAt: null })
    expect(out).toContain(`created ${fresh.accountName} (created ${day(fresh.createdAt)}, expiresIn: 3 months).`)
    expect(out).toContain(`  ! It replaces ${old.accountName}, which still works: created ${day(old.createdAt)}, expiresIn: 3 months.`)

    // However long ago it was created: the tool does not guess when it expires.
    putOnRecord(
      { accountName: old.accountName, daysAgo: 4000, expiresIn: '3 months', expiresAt: null },
      { accountName: fresh.accountName, daysAgo: 3 },
    )
    const sync = run(['sync', 'production'])
    expect(sync.out).toContain(`  ! ${old.accountName} (op-token): created ${day(recorded()[0].createdAt)}, expiresIn: 3 months`)
  })

  it('a record that cannot be written is a warning: the rotation is done and recorded as one', () => {
    // A directory where the file belongs: it can be neither read nor written.
    mkdirSync(record)

    const { code, out } = rotate()

    expect(code).toBe(0)
    expect(out).toMatch(/^\+ op-token\/production\s+ok/m)
    expect(out).toContain(`Warning: could not record the new service account in ${record}`)
    expect(out).toContain('superseded 1Password service accounts cannot be listed')
    expect(out).not.toMatch(/^\s+at /m)
    // The token is stored and the rotation is in the history.
    expect(recordedCalls()[1]).toBe(`op item edit Service account credential[concealed]=${TOKEN}`)
    expect(JSON.parse(readFileSync(state, 'utf-8')).lastRotated['production/op-token']).toBeDefined()
    expect(statSync(record).isDirectory()).toBe(true)

    // sync is not stopped by it either.
    const sync = run(['sync', 'production'])
    expect(sync.code).toBe(0)
    expect(sync.out).toContain('superseded 1Password service accounts cannot be listed')
  })

  it('a record it does not understand is left as it is, and mark-revoked refuses it', () => {
    writeFileSync(record, '{ "accounts": "none" }')

    const rotated = rotate()
    expect(rotated.code).toBe(0)
    expect(rotated.out).toContain(`${record} is not a record of service accounts`)

    const marked = run(['mark-revoked', 'production', 'op-token', 'my-app-automation-20261101T100000Z'])
    expect(marked.code).toBe(1)
    expect(marked.out).toContain(`Error: ${record} is not a record of service accounts`)

    expect(readFileSync(record, 'utf-8')).toBe('{ "accounts": "none" }')
  })

  it('records nothing in a preview, and nothing when the account could not be created', () => {
    expect(run(['rotate', 'production']).code).toBe(0)
    expect(existsSync(record)).toBe(false)

    // `op` fails: no account, so nothing to record.
    writeFileSync(join(repo, 'bin', 'op'), '#!/bin/sh\nexit 1\n')
    const failed = rotate()
    expect(failed.code).toBe(1)
    expect(existsSync(record)).toBe(false)
  })

  it('an account is recorded and named even when another secret of the run fails', () => {
    // A github-pat secret cannot be rotated: the run exits 1 after the service account was created.
    useConfig(`${config()}  - name: ci-token
    type: github-pat
    onePassword: { itemId: "CI token", field: "credential" }
    environments: [production]
`)
    rotate('--secret', 'op-token')
    const { code, out } = rotate('--notify')

    expect(code).toBe(1)
    expect(out).toMatch(/^x ci-token\/production\s+FAILED/m)
    const accounts = recorded()
    expect(accounts.map((a) => a.accountName)).toEqual(createdNames())
    expect(accounts).toHaveLength(2)
    expect(out).toContain(`  ! It replaces ${accounts[0].accountName}, which still works`)
    if (process.platform === 'darwin') {
      const notification = recordedCalls().find((c) => c.startsWith('osascript ')) ?? ''
      expect(notification).toContain(`Rotation failed in production: ci-token. See the log. Revoke the old 1Password service account ${accounts[0].accountName} on 1Password.com.`)
      expect(notification).not.toContain(TOKEN)
    }
  })

  it('an account is named, in the output and the notification, even when a later secret ends the run early', () => {
    useConfig(`${config()}  - name: op-token-ci
    type: op-service-account
    opServiceAccount:
      accountName: my-app-ci
      vault: My Vault
      permissions: read_items
      expiresIn: 90d
    onePassword: { itemId: "CI account", field: "credential" }
    environments: [production]
`)
    const OLD = 'my-app-automation-20261101T100000Z'
    putOnRecord({ accountName: OLD, daysAgo: 33 })
    // The second token cannot be stored: that rotation throws, after the first one is done.
    writeFileSync(join(repo, 'bin', 'op'), `${TOOL_STUB('op')}case "$*" in
  "item edit CI account "*) echo "the vault is locked" >&2; exit 1 ;;
esac
`)

    const { code, out } = rotate('--notify')

    expect(code).toBe(1)
    expect(out).toContain('Rotation failed: Failed to write field credential of 1Password item CI account: the vault is locked')
    // The first account was created and its token stored: it is on record, and the one it replaced is named.
    const [first, second] = createdNames()
    expect(second).toMatch(/^my-app-ci-\d{8}T\d{6}Z$/)
    expect(recorded().map((a) => a.accountName)).toEqual([OLD, first])
    expect(out).toContain(`1Password service account of op-token: created ${first} `)
    expect(out).toContain(`  ! It replaces ${OLD}, which still works`)
    expect(out).not.toContain(TOKEN)
    if (process.platform === 'darwin') {
      const notifications = recordedCalls().filter((c) => c.startsWith('osascript '))
      expect(notifications).toHaveLength(1)
      expect(notifications[0]).toContain(`Rotation failed in production. See the log. Revoke the old 1Password service account ${OLD} on 1Password.com.`)
      expect(notifications[0]).not.toContain(TOKEN)
    }
  })

  it('the scheduled job and a run in the repository share the record', () => {
    // What `schedule install` leaves for its job: the approval of its copy, one level above the directory it runs in.
    const sha256 = createHash('sha256').update(readFileSync(join(repo, '.environment-manager', 'rotation.yaml'))).digest('hex')
    writeFileSync(join(dirname(repo), 'approved.json'), JSON.stringify({ sha256, approvedAt: new Date().toISOString() }))

    const scheduled = run(['rotate', 'production', '--due', '--apply', '--notify', '--yes'], { EM_SCHEDULED: '1' })
    expect(scheduled.code).toBe(0)
    const manual = rotate()

    expect(manual.code).toBe(0)
    expect(recorded().map((a) => a.accountName)).toEqual(createdNames())
    expect(manual.out).toContain(`  ! It replaces ${createdNames()[0]}, which still works`)
  })

  // The notifier is only started on macOS.
  describe.runIf(process.platform === 'darwin')('the notification', () => {
    const notifications = (): string[] => recordedCalls().filter((c) => c.startsWith('osascript '))

    it('names the configured accountName when there is no earlier record', () => {
      const { code } = rotate('--notify')

      expect(code).toBe(0)
      expect(notifications()).toHaveLength(1)
      expect(notifications()[0]).toContain('Rotated in production: op-token. Revoke the old 1Password service account, named my-app-automation, on 1Password.com.')
      expect(notifications()[0]).not.toContain(TOKEN)
    })

    it('names the superseded account, and never holds the token', () => {
      rotate()
      const { code } = rotate('--notify')

      expect(code).toBe(0)
      const [old] = recorded()
      expect(notifications()).toHaveLength(1)
      expect(notifications()[0]).toContain(`Rotated in production: op-token. Revoke the old 1Password service account ${old.accountName} on 1Password.com.`)
      expect(notifications()[0]).not.toContain(TOKEN)
    })

    it('says nothing about revoking when the replaced account is marked as revoked', () => {
      putOnRecord({ accountName: 'my-app-automation-20261101T100000Z', daysAgo: 33, revokedAt: new Date().toISOString() })
      const { code, out } = rotate('--notify')

      expect(code).toBe(0)
      expect(out).toContain('  = It replaces my-app-automation-20261101T100000Z, which is marked as revoked.')
      expect(notifications()[0]).toContain('Rotated in production: op-token')
      expect(notifications()[0]).not.toContain('Revoke')
    })
  })
})
