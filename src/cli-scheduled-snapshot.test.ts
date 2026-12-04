import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { scheduledCommand, snapshotConfig } from './schedule.js'

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js')

// A database and a secret. Neither was ever rotated, so both are due.
const ROTATION_YAML = `
databases:
  - name: main
    rotationIntervalDays: 90
    neon: { projectId: "proj-main", productionBranchId: "br-main-prod", roleName: app_user }
    onePassword: { itemId: "main-item", field: "connection_string" }
secrets:
  - name: session-secret
    type: random
    rotationIntervalDays: 30
    onePassword: { itemId: "session-item", field: "session_secret" }
    environments: [production]
`

// The same file after someone changed where the secret is written.
const CHANGED_YAML = ROTATION_YAML.replace('session-item', 'other-item')

// Stand-ins that record what the CLI reaches for. `op`, `gh` and `osascript`
// are scripts in the only PATH directory; fetch is replaced before the CLI
// loads and answers as the Neon API would, so nothing here can reach a real
// service. Every read of a rotation.yaml or an approved.json is recorded too.
const TOOL_STUB = (tool: string) => `#!/bin/sh\nprintf '${tool} %s\\n' "$*" >> "$EM_TEST_CALLS"\n`
const PRELOAD = `
import fs, { appendFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

globalThis.fetch = async (url, init = {}) => {
  appendFileSync(process.env.EM_TEST_CALLS, \`fetch \${init.method ?? 'GET'} \${url}\\n\`)
  const body = String(url).includes('/reset_password')
    ? { role: { password: 'new-password' } }
    : { uri: 'postgres://app_user:new-password@db.example.test/neondb' }
  return new Response(JSON.stringify(body), { status: 200 })
}

const readFileSync = fs.readFileSync
fs.readFileSync = (path, ...rest) => {
  if (/(rotation\\.yaml|approved\\.json)$/.test(String(path))) appendFileSync(process.env.EM_TEST_READS, \`\${path}\\n\`)
  return readFileSync(path, ...rest)
}
syncBuiltinESMExports()
`

/** What the LaunchAgent runs, after node and the path of the CLI. */
const JOB = scheduledCommand('node', 'cli.js', 'production').slice(2)
const JOB_WITHOUT_NOTIFY = JOB.filter((arg) => arg !== '--notify')

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

describe('the scheduled job and its copy of rotation.yaml', () => {
  let base: string
  /** The repository `schedule install` was run in. */
  let repo: string
  /** Its data directory: approved.json, and the copy under config/. */
  let data: string
  /** The job's working directory. */
  let snapshot: string
  let copy: string
  let approval: string
  let calls: string
  let reads: string
  let state: string

  /** Runs the CLI in `cwd`, away from a terminal, with credentials in the environment. */
  function run(cwd: string, args: string[], extra: Record<string, string> = {}): { code: number; out: string } {
    const env: Record<string, string> = {
      PATH: join(base, 'bin'),
      HOME: base,
      EM_STATE_FILE: state,
      EM_DATA_HOME: join(base, 'data-home'),
      EM_TEST_CALLS: calls,
      EM_TEST_READS: reads,
      NEON_API_KEY: 'x',
      GITHUB_TOKEN: 'x',
      ...extra,
    }
    try {
      const out = execFileSync(
        process.execPath,
        ['--import', pathToFileURL(join(base, 'preload.mjs')).href, CLI_PATH, ...args],
        { cwd, encoding: 'utf-8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, killSignal: 'SIGKILL' },
      )
      return { code: 0, out }
    } catch (err: any) {
      // A CLI that hangs is stopped and fails the test here: vitest's own timer cannot fire during a synchronous spawn.
      if (err.code === 'ETIMEDOUT') throw new Error(`environment-manager ${args.join(' ')} did not exit within 15 s and was stopped`)
      return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
    }
  }

  /** As launchd starts the job: in the snapshot directory, with EM_SCHEDULED set. */
  const job = (args: string[] = JOB): { code: number; out: string } => run(snapshot, args, { EM_SCHEDULED: '1' })

  const lines = (path: string): string[] => (existsSync(path) ? readFileSync(path, 'utf-8').trim().split('\n') : [])
  /** Every call to op, gh, osascript or the network, in order. */
  const recordedCalls = (): string[] => lines(calls)
  /** The 1Password items that were written to, in order. */
  const editedItems = (): string[] => recordedCalls().filter((c) => c.startsWith('op item edit')).map((c) => c.split(' ')[3])
  const rotated = (): string[] => (existsSync(state) ? Object.keys(JSON.parse(readFileSync(state, 'utf-8')).lastRotated) : [])

  /** Refused for its copy: nothing was rotated, started, contacted or recorded. */
  function expectRefused(result: { code: number; out: string }, reason: string): void {
    expect(result.out).toContain(reason)
    expect(result.out).toContain('Nothing was rotated. Run `environment-manager schedule install production` in the repository')
    expect(result.code).toBe(1)
    expect(result.out).not.toContain('Rotation Summary')
    expect(result.out).not.toContain('About to rotate')
    expect(result.out).not.toMatch(/^\s+at /m)
    // Not 1Password, not Neon, not GitHub, not even `gh auth token`, and no notifier.
    expect(recordedCalls()).toEqual([])
    expect(existsSync(state)).toBe(false)
  }

  const CHANGED = "the schedule's copy of rotation.yaml has changed since `schedule install` approved it"
  const NO_APPROVAL = "cannot tell whether the schedule's copy of rotation.yaml is the one `schedule install` approved"

  beforeEach(() => {
    // The CLI reports the path it runs in, which on macOS is not the one mkdtemp returns.
    base = realpathSync(mkdtempSync(join(tmpdir(), 'em-scheduled-')))
    repo = join(base, 'repo')
    data = join(base, 'data')
    calls = join(base, 'calls.log')
    reads = join(base, 'reads.log')
    state = join(base, 'state.json')
    mkdirSync(join(repo, '.environment-manager'), { recursive: true })
    mkdirSync(data)
    writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), ROTATION_YAML)
    writeFileSync(join(base, 'preload.mjs'), PRELOAD)
    mkdirSync(join(base, 'bin'))
    for (const tool of ['op', 'gh', 'osascript']) {
      writeFileSync(join(base, 'bin', tool), TOOL_STUB(tool))
      chmodSync(join(base, 'bin', tool), 0o755)
    }
    // What `schedule install` does with rotation.yaml.
    snapshot = snapshotConfig(repo, data)
    copy = join(snapshot, '.environment-manager', 'rotation.yaml')
    approval = join(data, 'approved.json')
  })

  afterEach(() => rmSync(base, { recursive: true, force: true }))

  describe('with EM_SCHEDULED set, as in the LaunchAgent', () => {
    it('rotates what is due when its copy is the one schedule install approved', () => {
      const { code, out } = job()
      expect(code).toBe(0)
      expect(out).toMatch(/^\+ main\/production\s+ok\s+branch br-main-prod$/m)
      expect(out).toMatch(/^\+ session-secret\/production\s+ok$/m)
      expect(editedItems()).toEqual(['main-item', 'session-item'])
      expect(rotated()).toEqual(['production/main', 'production/session-secret'])
    })

    it('keeps to the approved copy when the repository changes after install', () => {
      writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), CHANGED_YAML)
      const { code } = job()
      expect(code).toBe(0)
      expect(editedItems()).toEqual(['main-item', 'session-item'])
    })

    it('accepts a schedule installed by an earlier release, which recorded the hash of the repository file', () => {
      rmSync(data, { recursive: true, force: true })
      mkdirSync(join(snapshot, '.environment-manager'), { recursive: true })
      copyFileSync(join(repo, '.environment-manager', 'rotation.yaml'), copy)
      writeFileSync(approval, JSON.stringify({
        sha256: sha256(join(repo, '.environment-manager', 'rotation.yaml')),
        approvedAt: '2026-01-01T00:00:00.000Z',
      }, null, 2) + '\n')

      const { code } = job()
      expect(code).toBe(0)
      expect(editedItems()).toEqual(['main-item', 'session-item'])
    })

    it('rotates nothing when its copy was changed after install', () => {
      writeFileSync(copy, CHANGED_YAML)
      const result = job(JOB_WITHOUT_NOTIFY)
      expectRefused(result, CHANGED)
      // It names the copy and the record it was compared with.
      expect(result.out).toContain(`${copy} does not have the SHA-256 recorded in ${approval}`)
    })

    it('compares bytes: a copy that says the same in other bytes is refused too', () => {
      appendFileSync(copy, '# reviewed\n')
      expectRefused(job(JOB_WITHOUT_NOTIFY), CHANGED)
    })

    it('rotates nothing when approved.json is missing', () => {
      rmSync(approval)
      const result = job(JOB_WITHOUT_NOTIFY)
      expectRefused(result, NO_APPROVAL)
      expect(result.out).toContain(`${approval} is missing, cannot be read or records no SHA-256`)
    })

    it.each([
      ['is not JSON', '{'],
      ['is empty', ''],
      ['records no hash', '{ "approvedAt": "2026-01-01T00:00:00.000Z" }'],
      ['records something that is not a SHA-256', '{ "sha256": true }'],
      ['holds no record at all', 'null'],
    ])('rotates nothing when approved.json %s', (_what, content) => {
      writeFileSync(approval, content)
      expectRefused(job(JOB_WITHOUT_NOTIFY), NO_APPROVAL)
    })

    it('rotates nothing when approved.json cannot be read as a file', () => {
      rmSync(approval)
      mkdirSync(approval)
      expectRefused(job(JOB_WITHOUT_NOTIFY), NO_APPROVAL)
    })

    it('rotates nothing when the copy itself is gone', () => {
      rmSync(copy)
      expectRefused(job(JOB_WITHOUT_NOTIFY), `cannot read the schedule's copy of rotation.yaml, ${copy}`)
    })

    it('does not parse a copy it refuses: a changed copy that is also not valid is reported as changed', () => {
      writeFileSync(copy, 'secrets:\n  - name: session-secret\n    type: random\n')
      const result = job(JOB_WITHOUT_NOTIFY)
      expectRefused(result, CHANGED)
      expect(result.out).not.toMatch(/config validation failed/i)
    })

    it('still validates a copy that is approved', () => {
      writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), 'secrets:\n  - name: session-secret\n    type: random\n')
      snapshotConfig(repo, data)
      const { code, out } = job(JOB_WITHOUT_NOTIFY)
      expect(code).toBe(1)
      expect(out).toMatch(/config validation failed/i)
      expect(out).toContain('  x secret "session-secret": environments must be a list of environment names')
      expect(recordedCalls()).toEqual([])
    })

    it('checks a preview too', () => {
      writeFileSync(copy, CHANGED_YAML)
      expectRefused(job(['rotate', 'production']), CHANGED)
    })

    it('checks before it looks at the environment name or at --yes', () => {
      writeFileSync(copy, CHANGED_YAML)
      const unknown = job(['rotate', 'prod', '--due', '--apply', '--yes'])
      expect(unknown.out).toContain(CHANGED)
      expect(unknown.out).toContain('`environment-manager schedule install prod`')
      expect(unknown.out).not.toContain('is not an environment')
      expect(unknown.code).toBe(1)

      const withoutYes = job(['rotate', 'production', '--due', '--apply'])
      expectRefused(withoutYes, CHANGED)
      expect(withoutYes.out).not.toContain('--yes')
    })

    // The notifier is only started on macOS.
    describe.runIf(process.platform === 'darwin')('with --notify', () => {
      const NOTIFICATION = "Nothing rotated in production: the schedule's copy of rotation.yaml is not the approved one. Run `environment-manager schedule install production` in the repository."

      it('the notification of a changed copy says to run schedule install again', () => {
        writeFileSync(copy, CHANGED_YAML)
        const { code, out } = job()
        expect(code).toBe(1)
        expect(out).toContain(CHANGED)
        const made = recordedCalls()
        expect(made).toHaveLength(1)
        expect(made[0]).toMatch(/^osascript /)
        expect(made[0]).toContain(NOTIFICATION)
        expect(existsSync(state)).toBe(false)
      })

      it('and so does the one of a missing approved.json', () => {
        rmSync(approval)
        const { code, out } = job()
        expect(code).toBe(1)
        expect(out).toContain(NO_APPROVAL)
        const made = recordedCalls()
        expect(made).toHaveLength(1)
        expect(made[0]).toContain(NOTIFICATION)
      })
    })

    it('reads its copy once, after approved.json, and parses what it read', () => {
      const { code } = job(JOB_WITHOUT_NOTIFY)
      expect(code).toBe(0)
      expect(editedItems()).toEqual(['main-item', 'session-item'])
      expect(lines(reads)).toEqual([approval, copy])
    })

    it('reads a copy it refuses once as well', () => {
      writeFileSync(copy, CHANGED_YAML)
      job(JOB_WITHOUT_NOTIFY)
      expect(lines(reads)).toEqual([approval, copy])
    })

    it('leaves the other commands as they were: record needs no approved.json', () => {
      const { code, out } = run(repo, ['record', 'production', 'session-secret'], { EM_SCHEDULED: '1' })
      expect(code).toBe(0)
      expect(out).toContain('Recorded session-secret as rotated in production now.')
    })
  })

  describe('without EM_SCHEDULED, as from a terminal, cron or CI', () => {
    const ROTATE = ['rotate', 'production', '--due', '--apply', '--yes']

    it('rotates in a repository that has no approved.json', () => {
      const { code, out } = run(repo, ROTATE)
      expect(code).toBe(0)
      expect(out).toMatch(/^\+ session-secret\/production\s+ok$/m)
      expect(editedItems()).toEqual(['main-item', 'session-item'])
      // One read of the file, and approved.json is not looked for.
      expect(lines(reads)).toEqual([join(repo, '.environment-manager', 'rotation.yaml')])
    })

    it('uses the rotation.yaml in the directory it is run from, whatever approved.json says', () => {
      writeFileSync(copy, CHANGED_YAML)
      const { code } = run(snapshot, ROTATE)
      expect(code).toBe(0)
      expect(editedItems()).toEqual(['main-item', 'other-item'])
      expect(lines(reads)).toEqual([copy])
    })

    it('an empty EM_SCHEDULED counts as not set', () => {
      rmSync(approval)
      const { code } = run(snapshot, ROTATE, { EM_SCHEDULED: '' })
      expect(code).toBe(0)
      expect(editedItems()).toEqual(['main-item', 'session-item'])
    })

    it('previews without it too', () => {
      const { code, out } = run(repo, ['rotate', 'production'])
      expect(code).toBe(0)
      expect(out).toMatch(/^~ session-secret\/production\s+dry-run/m)
      expect(recordedCalls()).toEqual([])
    })
  })

  describe('help', () => {
    // The help is wrapped to the width of the output.
    const help = (args: string[]): string => run(repo, args).out.replace(/\s+/g, ' ')

    it('schedule install --help says that it pins rotation.yaml as well as the release', () => {
      expect(help(['schedule', 'install', '--help']))
        .toContain('Install (or refresh) the LaunchAgent for this repo and environment, pinned to this release and to rotation.yaml as it is now')
    })

    it('schedule status --help says that it reports a changed rotation.yaml and a changed copy', () => {
      expect(help(['schedule', 'status', '--help']))
        .toContain("Show whether the LaunchAgent is installed, its pinned release, whether rotation.yaml or the schedule's copy of it changed since install, and recent log lines")
    })
  })
})
