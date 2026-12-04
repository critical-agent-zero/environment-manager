import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { computeFingerprint, computeKeyedFingerprint, type FingerprintTarget } from './fingerprint.js'

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js')

const KEY_REF = 'op://My Vault/environment-manager/fingerprint_key'
const KEY = 'fingerprint-key-from-1password'
const STORAGE_VALUE = 'storage-value-from-1password'
const SESSION_VALUE = 'session-value-from-1password'

const KEY_LINE = `fingerprintKey: "${KEY_REF}"\n`

// One value at three targets, a second secret that `rotate` can rotate, and a
// third that goes nowhere in GitHub.
const ENTRIES = `databases: []
secrets:
  - name: storage-write-key
    type: external
    onePassword: { itemId: "storage-item", field: "secret_access_key" }
    github:
      - { owner: my-org, repo: my-app, secretName: STORAGE_KEY }
      - { owner: my-org, repo: my-app, githubEnvironment: production-deploy, secretName: STORAGE_KEY }
      - { owner: my-org, repo: other-app, secretName: STORAGE_KEY }
    environments: [production]
  - name: session-secret
    type: random
    rotationIntervalDays: 30
    onePassword: { itemId: "session-item", field: "session_secret" }
    github:
      - { owner: my-org, repo: my-app, secretName: SESSION_SECRET }
    environments: [production]
  - name: local-only
    type: random
    onePassword: { itemId: "local-item", field: "value" }
    environments: [production]
`

const LOCAL_ONLY = `databases: []
secrets:
  - name: local-only
    type: random
    onePassword: { itemId: "local-item", field: "value" }
    environments: [production]
`

// A database, an OIDC client secret that `sync` writes to it, and a secret
// with a GitHub target that has the database's name: the push after a
// rotation takes the secrets that are named like what was rotated.
const WITH_DATABASE = `databases:
  - name: main
    neon: { projectId: "proj-main", productionBranchId: "br-main-prod", previewBranchId: "br-main-preview", roleName: app_user }
    onePassword: { itemId: "main-item", field: "connection_string" }
secrets:
  - name: web-client-secret
    type: idp-client
    oidcClientId: web-app
    idpDatabase: main
    onePassword: { itemId: "oidc-item", field: "web_client_secret" }
    environments: [production]
  - name: main
    type: external
    onePassword: { itemId: "storage-item", field: "secret_access_key" }
    github:
      - { owner: my-org, repo: my-app, secretName: STORAGE_KEY }
    environments: [production]
`

const REPOSITORY: FingerprintTarget = { owner: 'my-org', repo: 'my-app', secretName: 'STORAGE_KEY' }
const ENVIRONMENT: FingerprintTarget = { ...REPOSITORY, githubEnvironment: 'production-deploy' }
const OTHER_REPOSITORY: FingerprintTarget = { owner: 'my-org', repo: 'other-app', secretName: 'STORAGE_KEY' }
const SESSION: FingerprintTarget = { owner: 'my-org', repo: 'my-app', secretName: 'SESSION_SECRET' }
const STORAGE_TARGETS = [REPOSITORY, ENVIRONMENT, OTHER_REPOSITORY]

/** The path of the variable that holds a target's fingerprint, as the GitHub stand-in keeps it. */
function variableOf(target: FingerprintTarget): string {
  const scope = target.githubEnvironment === undefined ? 'actions' : `environments/${target.githubEnvironment}`
  return `/repos/${target.owner}/${target.repo}/${scope}/variables/${target.secretName}__FINGERPRINT`
}

// The `op` stand-in records its arguments. It gives the key for the
// reference, unless EM_TEST_KEY_UNREADABLE is set, and the two values; a
// rotation's `op item edit` replaces the session value it then reads back.
// It uses shell builtins only: the stand-ins are all there is on PATH. `gh`
// and `osascript` only record.
const OP_STUB = `#!/bin/sh
printf 'op %s\\n' "$*" >> "$EM_TEST_CALLS"
case "$*" in
  "read ${KEY_REF}")
    if [ -n "$EM_TEST_KEY_UNREADABLE" ]; then
      echo '[ERROR] could not read secret: the item is not in this vault' >&2
      exit 1
    fi
    printf '%s\\n' "$EM_TEST_KEY" ;;
  "item get storage-item "*) echo ${STORAGE_VALUE} ;;
  "item get session-item "*) read -r value < "$EM_TEST_SESSION"; printf '%s\\n' "$value" ;;
  "item edit session-item "*) printf '%s\\n' "\${4#*=}" > "$EM_TEST_SESSION" ;;
esac
`
const OTHER_STUB = (tool: string) => `#!/bin/sh
printf '${tool} %s\\n' "$*" >> "$EM_TEST_CALLS"
`

// fetch is replaced before the CLI loads, by a GitHub that keeps its
// variables in a file, so that what one command writes the next one reads.
// Every environment exists and every secret can be written. Nothing here can
// reach a real service.
const FETCH_STUB = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const file = process.env.EM_TEST_VARIABLES
globalThis.fetch = async (url, init = {}) => {
  const method = init.method ?? 'GET'
  const path = new URL(url).pathname
  appendFileSync(process.env.EM_TEST_CALLS, \`fetch \${method} \${path}\\n\`)
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status })
  if (path.endsWith('/secrets/public-key')) return json({ key: Buffer.alloc(32, 7).toString('base64'), key_id: 'key-1' })
  const variable = path.match(/^(.*\\/variables)(?:\\/([^/]+))?$/)
  if (variable) {
    const variables = existsSync(file) ? JSON.parse(readFileSync(file, 'utf-8')) : {}
    const body = init.body ? JSON.parse(init.body) : {}
    const id = \`\${variable[1]}/\${variable[2] ?? body.name}\`
    if (method === 'GET') return id in variables ? json({ value: variables[id] }) : json({ message: 'Not Found' }, 404)
    if (method === 'PATCH' && !(id in variables)) return json({ message: 'Not Found' }, 404)
    variables[id] = body.value
    writeFileSync(file, JSON.stringify(variables))
    return json({}, method === 'POST' ? 201 : 200)
  }
  if (path.includes('/secrets/')) return json({}, 201)
  return json({})
}
`

describe('fingerprintKey: keyed fingerprints for GitHub secrets', () => {
  let repo: string
  let calls: string
  let state: string
  let variablesFile: string
  let sessionFile: string

  /** Runs the CLI with a GitHub token and `extra` in its environment; only the stand-ins are on PATH. */
  function run(args: string[], extra: Record<string, string> = {}): { code: number; out: string } {
    const env: Record<string, string> = {
      PATH: join(repo, 'bin'),
      // Whatever a command would keep in the home directory stays in the temporary one.
      HOME: repo,
      EM_STATE_FILE: state,
      EM_DATA_HOME: join(repo, 'data'),
      EM_TEST_CALLS: calls,
      EM_TEST_VARIABLES: variablesFile,
      EM_TEST_SESSION: sessionFile,
      EM_TEST_KEY: KEY,
      GITHUB_TOKEN: 'x',
      ...extra,
    }
    try {
      const out = execFileSync(
        process.execPath,
        ['--import', pathToFileURL(join(repo, 'fetch-stub.mjs')).href, CLI_PATH, ...args],
        { cwd: repo, encoding: 'utf-8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, killSignal: 'SIGKILL' },
      )
      return { code: 0, out }
    } catch (err: any) {
      // A CLI that hangs is stopped and fails the test here: vitest's own timer cannot fire during a synchronous spawn.
      if (err.code === 'ETIMEDOUT') throw new Error(`environment-manager ${args.join(' ')} did not exit within 15 s and was stopped`)
      return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
    }
  }

  function useConfig(yaml: string): void {
    writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), yaml)
  }

  /** Every call to op, gh, osascript or the network, in order. */
  function recordedCalls(): string[] {
    return existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n') : []
  }
  const forgetCalls = (): void => rmSync(calls, { force: true })

  const opCalls = (): string[] => recordedCalls().filter((c) => c.startsWith('op '))
  const keyReads = (): string[] => recordedCalls().filter((c) => c === `op read ${KEY_REF}`)
  /** `<METHOD> <path>` of every GitHub request that writes. */
  const writes = (): string[] => recordedCalls().filter((c) => c.startsWith('fetch ') && !c.startsWith('fetch GET ')).map((c) => c.slice('fetch '.length))

  /** The fingerprint variables GitHub holds, by path. */
  const variables = (): Record<string, string> => (existsSync(variablesFile) ? JSON.parse(readFileSync(variablesFile, 'utf-8')) : {})
  const fingerprintAt = (target: FingerprintTarget): string | undefined => variables()[variableOf(target)]
  const sessionValue = (): string => readFileSync(sessionFile, 'utf-8').trim()

  /** GitHub as an earlier `sync --apply` without a key left it: an fp: fingerprint at every target. */
  function seedUnkeyedFingerprints(): void {
    const seeded: Record<string, string> = { [variableOf(SESSION)]: computeFingerprint(SESSION_VALUE) }
    for (const target of STORAGE_TARGETS) seeded[variableOf(target)] = computeFingerprint(STORAGE_VALUE)
    writeFileSync(variablesFile, JSON.stringify(seeded))
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'em-fingerprint-key-'))
    calls = join(repo, 'calls.log')
    state = join(repo, 'state.json')
    variablesFile = join(repo, 'github-variables.json')
    sessionFile = join(repo, 'session-value')
    writeFileSync(sessionFile, `${SESSION_VALUE}\n`)
    mkdirSync(join(repo, '.environment-manager'))
    useConfig(KEY_LINE + ENTRIES)
    writeFileSync(join(repo, 'fetch-stub.mjs'), FETCH_STUB)
    mkdirSync(join(repo, 'bin'))
    writeFileSync(join(repo, 'bin', 'op'), OP_STUB)
    for (const tool of ['gh', 'osascript']) writeFileSync(join(repo, 'bin', tool), OTHER_STUB(tool))
    for (const tool of ['op', 'gh', 'osascript']) chmodSync(join(repo, 'bin', tool), 0o755)
  })

  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  describe('with fingerprintKey', () => {
    it('sync --apply writes fp2: fingerprints, bound to each target, and verify then reports OK', () => {
      const applied = run(['sync', 'production', '--apply'])
      expect(applied.code).toBe(0)
      expect(applied.out).toContain('+ STORAGE_KEY (my-org/my-app): updated')
      expect(applied.out).toContain('+ STORAGE_KEY (my-org/my-app [production-deploy]): updated')

      for (const target of STORAGE_TARGETS) {
        expect(fingerprintAt(target)).toBe(computeKeyedFingerprint(KEY, target, STORAGE_VALUE))
        expect(fingerprintAt(target)).toMatch(/^fp2:[0-9a-f]{64}$/)
      }
      expect(fingerprintAt(SESSION)).toBe(computeKeyedFingerprint(KEY, SESSION, SESSION_VALUE))
      // One value at three targets: three fingerprints, and none is the unkeyed one.
      expect(new Set(STORAGE_TARGETS.map(fingerprintAt)).size).toBe(3)
      expect(Object.values(variables())).not.toContain(computeFingerprint(STORAGE_VALUE))
      // The key was read once, and no output shows it or a secret.
      expect(keyReads()).toHaveLength(1)
      expect(applied.out).not.toContain(KEY)
      expect(applied.out).not.toContain(STORAGE_VALUE)

      forgetCalls()
      const verified = run(['verify', 'production'])
      expect(verified.out).toBe([
        'GitHub Secrets (my-org/my-app):', '  STORAGE_KEY: OK', '  SESSION_SECRET: OK', '',
        'GitHub Secrets (my-org/my-app [production-deploy]):', '  STORAGE_KEY: OK', '',
        'GitHub Secrets (my-org/other-app):', '  STORAGE_KEY: OK', '', '',
      ].join('\n'))
      expect(verified.code).toBe(0)
      expect(keyReads()).toHaveLength(1)
      expect(writes()).toEqual([])

      const preview = run(['sync', 'production'])
      expect(preview.code).toBe(0)
      expect(preview.out).not.toMatch(/MISMATCH|OLD FORMAT|UNVERIFIED/)
      expect(writes()).toEqual([])
    })

    it('rotate --apply writes an fp2: fingerprint for what it rotated, with a key it read before rotating', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--secret', 'session-secret'])
      expect(code).toBe(0)
      expect(out).toContain('+ SESSION_SECRET (my-org/my-app): updated')

      expect(sessionValue()).not.toBe(SESSION_VALUE)
      expect(fingerprintAt(SESSION)).toBe(computeKeyedFingerprint(KEY, SESSION, sessionValue()))
      // Only what was rotated is pushed.
      expect(Object.keys(variables())).toEqual([variableOf(SESSION)])

      const order = opCalls().map((c) => c.split(' ').slice(0, 3).join(' '))
      expect(order.indexOf('op read op://My')).toBeGreaterThanOrEqual(0)
      expect(order.indexOf('op read op://My')).toBeLessThan(order.indexOf('op item edit'))
      expect(keyReads()).toHaveLength(1)
    })

    it('migrates without a command: fp: fingerprints are old format until sync --apply rewrites them', () => {
      seedUnkeyedFingerprints()

      const verified = run(['verify', 'production'])
      expect(verified.code).toBe(1)
      expect(verified.out.match(/OLD FORMAT/g)).toHaveLength(4)
      expect(verified.out).toContain('  STORAGE_KEY: OLD FORMAT (its fingerprint was made without fingerprintKey; sync --apply rewrites the secret and its fingerprint)')
      expect(verified.out).not.toContain('MISMATCH')

      const preview = run(['sync', 'production'])
      expect(preview.code).toBe(0)
      expect(preview.out.match(/OLD FORMAT/g)).toHaveLength(4)
      expect(preview.out).not.toContain('MISMATCH')
      expect(writes()).toEqual([])

      const applied = run(['sync', 'production', '--apply'])
      expect(applied.code).toBe(0)
      expect(applied.out.match(/: updated/g)).toHaveLength(4)
      // The secret is written again with its fingerprint, at every target.
      expect(writes().filter((w) => w.startsWith('PUT ') && w.includes('/secrets/'))).toHaveLength(4)
      for (const target of STORAGE_TARGETS) expect(fingerprintAt(target)).toBe(computeKeyedFingerprint(KEY, target, STORAGE_VALUE))
      expect(fingerprintAt(SESSION)).toBe(computeKeyedFingerprint(KEY, SESSION, SESSION_VALUE))

      const again = run(['verify', 'production'])
      expect(again.code).toBe(0)
      expect(again.out).not.toMatch(/OLD FORMAT|MISMATCH/)
    })

    it('a changed key is drift: verify reports a mismatch, and sync --apply rewrites', () => {
      expect(run(['sync', 'production', '--apply']).code).toBe(0)
      const NEW_KEY = { EM_TEST_KEY: 'another-fingerprint-key' }

      const verified = run(['verify', 'production'], NEW_KEY)
      expect(verified.code).toBe(1)
      expect(verified.out.match(/MISMATCH/g)).toHaveLength(4)
      expect(verified.out).not.toContain('OLD FORMAT')

      const applied = run(['sync', 'production', '--apply'], NEW_KEY)
      expect(applied.out.match(/: updated/g)).toHaveLength(4)
      expect(fingerprintAt(REPOSITORY)).toBe(computeKeyedFingerprint('another-fingerprint-key', REPOSITORY, STORAGE_VALUE))
      expect(run(['verify', 'production'], NEW_KEY).code).toBe(0)
    })
  })

  describe('a key that cannot be read', () => {
    const UNREADABLE = { EM_TEST_KEY_UNREADABLE: '1' }

    function expectStopped({ code, out }: { code: number; out: string }): void {
      expect(code).toBe(1)
      expect(out).toContain('Failed to read fingerprintKey: ')
      expect(out).toContain(KEY_REF)
      expect(out).toContain('No fingerprint is made without the key.')
      expect(out).not.toMatch(/^\s+at /m)
      // Nothing was compared or written, in GitHub or in 1Password, and no value was read.
      expect(recordedCalls().filter((c) => c.startsWith('fetch '))).toEqual([])
      expect(opCalls()).toEqual([`op read ${KEY_REF}`])
    }

    it('stops verify and sync, in a preview and with --apply, and leaves every fingerprint as it was', () => {
      seedUnkeyedFingerprints()
      const before = variables()

      for (const args of [['verify', 'production'], ['sync', 'production'], ['sync', 'production', '--apply']]) {
        forgetCalls()
        const result = run(args, UNREADABLE)
        expectStopped(result)
        expect(result.out).not.toMatch(/OK|OLD FORMAT|MISMATCH|updated/)
      }
      expect(variables()).toEqual(before)
    })

    it('never falls back to an fp: fingerprint where GitHub has none yet', () => {
      expectStopped(run(['sync', 'production', '--apply'], UNREADABLE))
      expect(existsSync(variablesFile)).toBe(false)
    })

    it('stops rotate --apply before anything is rotated', () => {
      const result = run(['rotate', 'production', '--apply', '--yes', '--secret', 'session-secret'], UNREADABLE)
      expectStopped(result)
      expect(result.out).toContain('Rotation failed: Failed to read fingerprintKey: ')
      expect(sessionValue()).toBe(SESSION_VALUE)
      expect(existsSync(state)).toBe(false)
      expect(existsSync(variablesFile)).toBe(false)
    })

    describe('with a database in rotation.yaml', () => {
      // The key for the Neon API is there, so only the fingerprint key stops these runs.
      const UNREADABLE_WITH_NEON = { ...UNREADABLE, NEON_API_KEY: 'x' }
      beforeEach(() => useConfig(KEY_LINE + WITH_DATABASE))

      it('stops sync before it reads or writes an OIDC client database', () => {
        for (const args of [['sync', 'production'], ['sync', 'production', '--apply']]) {
          forgetCalls()
          // Neither the Neon API nor the client secret in 1Password was asked for.
          expectStopped(run(args, UNREADABLE_WITH_NEON))
        }
      })

      it('stops rotate --apply before a database whose name a secret with a GitHub target has', () => {
        const result = run(['rotate', 'production', '--apply', '--yes', '--service', 'main'], UNREADABLE_WITH_NEON)
        expectStopped(result)
        expect(result.out).toContain('Rotation failed: Failed to read fingerprintKey: ')
        expect(existsSync(state)).toBe(false)
      })
    })

    it('is an error for an empty field too', () => {
      const { code, out } = run(['verify', 'production'], { EM_TEST_KEY: '' })
      expect(code).toBe(1)
      expect(out).toContain(`Error: fingerprintKey: the field "${KEY_REF}" is empty.`)
      expect(recordedCalls().filter((c) => c.startsWith('fetch '))).toEqual([])
    })
  })

  describe('the key is read only when a GitHub target is checked', () => {
    // Were the key asked for, these runs would fail.
    const UNREADABLE = { EM_TEST_KEY_UNREADABLE: '1' }

    it('rotate --due with nothing due contacts neither 1Password nor GitHub', () => {
      writeFileSync(state, JSON.stringify({ lastRotated: { 'production/session-secret': new Date().toISOString() } }))
      const { code, out } = run(['rotate', 'production', '--due', '--apply', '--yes'], UNREADABLE)
      expect(code).toBe(0)
      expect(out).toContain('nothing due for rotation in production')
      expect(recordedCalls()).toEqual([])
    })

    it('rotate --apply of a secret with no GitHub target does not read it', () => {
      const { code } = run(['rotate', 'production', '--apply', '--yes', '--secret', 'local-only'], UNREADABLE)
      expect(code).toBe(0)
      expect(keyReads()).toEqual([])
      expect(opCalls().some((c) => c.startsWith('op item edit local-item '))).toBe(true)
    })

    it('a rotate preview and rotate --apply --skip-sync push nothing, and do not read it', () => {
      expect(run(['rotate', 'production', '--secret', 'session-secret'], UNREADABLE).code).toBe(0)
      expect(run(['rotate', 'production', '--apply', '--yes', '--secret', 'session-secret', '--skip-sync'], UNREADABLE).code).toBe(0)
      expect(keyReads()).toEqual([])
      expect(sessionValue()).not.toBe(SESSION_VALUE)
      expect(existsSync(variablesFile)).toBe(false)
    })

    it('verify and sync do not read it when the environment has no GitHub target', () => {
      useConfig(KEY_LINE + LOCAL_ONLY)
      const verified = run(['verify', 'production'], UNREADABLE)
      expect(verified.code).toBe(0)
      expect(verified.out).toContain('No GitHub secrets configured for this environment.')
      expect(run(['sync', 'production'], UNREADABLE).code).toBe(0)
      expect(run(['sync', 'production', '--apply'], UNREADABLE).code).toBe(0)
      expect(recordedCalls()).toEqual([])
    })

    it('record and schedule status do not read it', () => {
      expect(run(['record', 'production', 'storage-write-key'], UNREADABLE).code).toBe(0)
      const status = run(['schedule', 'status', 'production'], UNREADABLE)
      if (process.platform === 'darwin') {
        // PATH holds no launchctl, so the agent counts as not loaded.
        expect(status.code).toBe(0)
      } else {
        // launchd is macOS-only: the command stops there, before anything is read.
        expect(status.code).toBe(1)
        expect(status.out).toContain('macOS-only')
      }
      expect(opCalls()).toEqual([])
    })
  })

  describe('without fingerprintKey', () => {
    beforeEach(() => useConfig(ENTRIES))

    it('fingerprints and output are what they were: fp:, one per value, and 1Password is asked for no key', () => {
      const applied = run(['sync', 'production', '--apply'])
      expect(applied.code).toBe(0)
      expect(applied.out).toContain([
        'GitHub Secret Reconciliation:',
        '  + STORAGE_KEY (my-org/my-app): updated',
        '  + STORAGE_KEY (my-org/my-app [production-deploy]): updated',
        '  + STORAGE_KEY (my-org/other-app): updated',
        '  + SESSION_SECRET (my-org/my-app): updated',
        '',
      ].join('\n'))

      for (const target of STORAGE_TARGETS) expect(fingerprintAt(target)).toBe(computeFingerprint(STORAGE_VALUE))
      expect(fingerprintAt(SESSION)).toBe(computeFingerprint(SESSION_VALUE))
      expect(fingerprintAt(REPOSITORY)).toMatch(/^fp:[0-9a-f]{16}$/)

      const verified = run(['verify', 'production'])
      expect(verified.out).toBe([
        'GitHub Secrets (my-org/my-app):', '  STORAGE_KEY: OK', '  SESSION_SECRET: OK', '',
        'GitHub Secrets (my-org/my-app [production-deploy]):', '  STORAGE_KEY: OK', '',
        'GitHub Secrets (my-org/other-app):', '  STORAGE_KEY: OK', '', '',
      ].join('\n'))
      expect(verified.code).toBe(0)
      expect(opCalls().filter((c) => c.startsWith('op read'))).toEqual([])
    })

    it('rotate --apply writes an fp: fingerprint', () => {
      expect(run(['rotate', 'production', '--apply', '--yes', '--secret', 'session-secret']).code).toBe(0)
      expect(fingerprintAt(SESSION)).toBe(computeFingerprint(sessionValue()))
      expect(opCalls().filter((c) => c.startsWith('op read'))).toEqual([])
    })

    it('a mismatch is reported as before, with both fingerprints', () => {
      writeFileSync(variablesFile, JSON.stringify({ [variableOf(REPOSITORY)]: 'fp:0000000000000000' }))
      const { code, out } = run(['verify', 'production'])
      expect(code).toBe(1)
      expect(out).toContain(`  STORAGE_KEY: MISMATCH (op: ${computeFingerprint(STORAGE_VALUE)} github: fp:0000000000000000)`)
      expect(out).not.toContain('OLD FORMAT')
    })

    it('after the key is removed, an fp2: fingerprint is a mismatch, and sync --apply goes back to fp:', () => {
      useConfig(KEY_LINE + ENTRIES)
      expect(run(['sync', 'production', '--apply']).code).toBe(0)
      useConfig(ENTRIES)

      const verified = run(['verify', 'production'])
      expect(verified.code).toBe(1)
      expect(verified.out.match(/MISMATCH/g)).toHaveLength(4)

      expect(run(['sync', 'production', '--apply']).code).toBe(0)
      for (const target of STORAGE_TARGETS) expect(fingerprintAt(target)).toBe(computeFingerprint(STORAGE_VALUE))
      expect(run(['verify', 'production']).code).toBe(0)
    })
  })

  describe('a fingerprintKey that is not an op:// reference', () => {
    const COMMANDS: Array<[string[], Record<string, string>]> = [
      [['sync', 'production'], {}],
      [['sync', 'production', '--apply'], {}],
      [['verify', 'production'], {}],
      [['rotate', 'production'], {}],
      [['rotate', 'production', '--apply', '--yes'], {}],
      [['rotate', 'production', '--due', '--apply', '--yes'], {}],
      [['record', 'production', 'storage-write-key'], {}],
      // No op or gh on PATH: an install that got past the config would stop there.
      [['schedule', 'install', 'production'], { PATH: '' }],
      [['schedule', 'status', 'production'], { PATH: '' }],
    ]

    function expectRefused(yaml: string, message: string): void {
      useConfig(yaml)
      for (const [args, extra] of COMMANDS) {
        const { code, out } = run(args, extra)
        expect(out).toMatch(/config validation failed/i)
        expect(out).toContain(`  x ${message}`)
        expect(code).toBe(1)
        expect(out).not.toMatch(/^\s+at /m)
      }
      // Nothing was started, contacted or written.
      expect(recordedCalls()).toEqual([])
      expect(existsSync(state)).toBe(false)
      expect(existsSync(join(repo, 'data'))).toBe(false)
      expect(existsSync(join(repo, 'Library'))).toBe(false)
    }

    it('a literal key fails validation in every command that reads rotation.yaml', () => {
      expectRefused(`fingerprintKey: "0123456789abcdef0123456789abcdef"\n${ENTRIES}`, 'fingerprintKey must be an op:// reference, not a literal value')
    })

    it('so does a key with no value, which does not mean fingerprints without a key', () => {
      expectRefused(`fingerprintKey:\n${ENTRIES}`, 'fingerprintKey has an empty value')
    })

    it('and a reference without a field', () => {
      expectRefused(
        `fingerprintKey: "op://My Vault/environment-manager"\n${ENTRIES}`,
        'fingerprintKey op:// URI should have at least 3 path segments (vault/item/field), got 2',
      )
    })
  })

  it('the help of verify, sync and rotate says what fingerprintKey changes', () => {
    const verify = run(['verify', '--help']).out
    expect(verify).toContain('fingerprintKey')
    expect(verify).toContain('OLD FORMAT')
    expect(verify).toContain('exits 1 unless every target is OK')

    const sync = run(['sync', '--help']).out
    expect(sync).toContain('fingerprintKey')
    expect(sync).toContain('OLD FORMAT')

    expect(run(['rotate', '--help']).out).toContain('fingerprintKey')
  })
})
