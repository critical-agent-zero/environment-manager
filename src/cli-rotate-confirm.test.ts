import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js')

// Two databases and three secrets. Everything with an interval was never
// rotated, so it is due. `main` has no staging branch, `manual-key` is never
// rotated by the tool, and `staging-secret` is not in production.
const ROTATION_YAML = `
toolEnv:
  NEON_API_KEY: "op://My Vault/Neon/credential"
databases:
  - name: main
    rotationIntervalDays: 90
    neon: { projectId: "proj-main", productionBranchId: "br-main-prod", previewBranchId: "br-main-preview", roleName: app_user }
    onePassword: { itemId: "main-item", field: "connection_string" }
  - name: analytics
    rotationIntervalDays: 90
    neon: { projectId: "proj-analytics", productionBranchId: "br-analytics-prod", roleName: app_user }
    onePassword: { itemId: "analytics-item", field: "connection_string" }
secrets:
  - name: session-secret
    type: random
    rotationIntervalDays: 30
    onePassword: { itemId: "session-item", field: "session_secret" }
    environments: [production]
  - name: manual-key
    type: external
    rotationIntervalDays: 90
    onePassword: { itemId: "manual-item", field: "manual_key" }
    environments: [production]
  - name: staging-secret
    type: random
    onePassword: { itemId: "staging-item", field: "staging_secret" }
    environments: [staging]
`

// Stand-ins that record what the CLI reaches for. `op`, `gh` and `osascript`
// are scripts in the only PATH directory; fetch is replaced before the CLI
// loads and answers as the Neon API would, so nothing here can reach a real
// service. The CLI's stdin and stdout are not terminals: nobody can be asked.
const TOOL_STUB = (tool: string) => `#!/bin/sh\nprintf '${tool} %s\\n' "$*" >> "$EM_TEST_CALLS"\n`
const FETCH_STUB = `
import { appendFileSync } from 'node:fs'
globalThis.fetch = async (url, init = {}) => {
  appendFileSync(process.env.EM_TEST_CALLS, \`fetch \${init.method ?? 'GET'} \${url}\\n\`)
  const body = String(url).includes('/reset_password')
    ? { role: { password: 'new-password' } }
    : { uri: 'postgres://app_user:new-password@db.example.test/neondb' }
  return new Response(JSON.stringify(body), { status: 200 })
}
`

const NEEDS_YES = 'rotate --apply asks before it rotates, and this is not a terminal, so it cannot ask: nothing was rotated. Add --yes to rotate without the question.'

describe('rotate --apply: the confirmation', () => {
  let repo: string
  let calls: string
  let state: string

  /** Runs the CLI away from a terminal. Without NEON_API_KEY in `extra`, a run that loads credentials asks `op` for it. */
  function run(args: string[], extra: Record<string, string> = {}): { code: number; out: string } {
    const env: Record<string, string> = {
      PATH: join(repo, 'bin'),
      HOME: repo,
      EM_STATE_FILE: state,
      EM_DATA_HOME: join(repo, 'data'),
      EM_TEST_CALLS: calls,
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

  const CREDENTIALS = { NEON_API_KEY: 'x', GITHUB_TOKEN: 'x' }

  /** Every call to op, gh, osascript or the network, in order. */
  function recordedCalls(): string[] {
    return existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n') : []
  }

  /** The names in the list shown before the question, in order. */
  function listed(out: string): string[] {
    const lines = out.split('\n')
    const start = lines.findIndex((l) => l.startsWith('About to rotate in '))
    if (start === -1) return []
    const names: string[] = []
    for (const line of lines.slice(start + 1)) {
      const match = line.match(/^ {2}(\S+) {2,}\S/)
      if (!match) break
      names.push(match[1])
    }
    return names
  }

  /** Nothing was rotated, contacted or recorded, and the message names --yes. */
  function expectNeedsYes(result: { code: number; out: string }): void {
    expect(result.out).toContain(`Error: ${NEEDS_YES}`)
    expect(result.code).toBe(1)
    expect(result.out).not.toContain('Rotation Summary')
    // Not 1Password, not Neon, not GitHub, not even `gh auth token`.
    expect(recordedCalls()).toEqual([])
    expect(existsSync(state)).toBe(false)
  }

  const recent = () => new Date().toISOString()

  /**
   * What `schedule install` leaves for its job: the SHA-256 of rotation.yaml in approved.json, one level above
   * the directory the job runs in. A run with EM_SCHEDULED set rotates nothing without it.
   */
  function approveSnapshot(): void {
    const sha256 = createHash('sha256').update(readFileSync(join(repo, '.environment-manager', 'rotation.yaml'))).digest('hex')
    writeFileSync(join(dirname(repo), 'approved.json'), JSON.stringify({ sha256, approvedAt: new Date().toISOString() }))
  }

  beforeEach(() => {
    // One level down, so that approved.json has a directory of its own to be in.
    repo = join(mkdtempSync(join(tmpdir(), 'em-confirm-')), 'config')
    mkdirSync(repo)
    calls = join(repo, 'calls.log')
    state = join(repo, 'state.json')
    mkdirSync(join(repo, '.environment-manager'))
    writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), ROTATION_YAML)
    writeFileSync(join(repo, 'fetch-stub.mjs'), FETCH_STUB)
    mkdirSync(join(repo, 'bin'))
    for (const tool of ['op', 'gh', 'osascript']) {
      writeFileSync(join(repo, 'bin', tool), TOOL_STUB(tool))
      chmodSync(join(repo, 'bin', tool), 0o755)
    }
  })

  afterEach(() => rmSync(dirname(repo), { recursive: true, force: true }))

  describe('not run from a terminal, without --yes', () => {
    it('lists what it would rotate, rotates nothing and exits 1', () => {
      const result = run(['rotate', 'production', '--apply'])
      expectNeedsYes(result)
      expect(result.out).toContain('About to rotate in production:')
      expect(listed(result.out)).toEqual(['main', 'analytics', 'session-secret'])
    })

    it('shows each database with its branch, and that its current password stops working', () => {
      const { out } = run(['rotate', 'production', '--apply'])
      expect(out).toMatch(/^ {2}main {2,}database, Neon branch br-main-prod: the current password of app_user stops working$/m)
      expect(out).toMatch(/^ {2}analytics {2,}database, Neon branch br-analytics-prod: the current password of app_user stops working$/m)
      expect(out).toMatch(/^ {2}session-secret {2,}secret \(random\)$/m)
    })

    it('does so with credentials in the environment too, and uses none', () => {
      expectNeedsYes(run(['rotate', 'production', '--apply'], CREDENTIALS))
    })

    it('lists only what --secret, --service and --mode select', () => {
      const secret = run(['rotate', 'production', '--apply', '--secret', 'session-secret'])
      expectNeedsYes(secret)
      expect(listed(secret.out)).toEqual(['session-secret'])

      const service = run(['rotate', 'production', '--apply', '--service', 'analytics'])
      expectNeedsYes(service)
      expect(listed(service.out)).toEqual(['analytics'])

      const mode = run(['rotate', 'production', '--apply', '--mode', 'db'])
      expectNeedsYes(mode)
      expect(listed(mode.out)).toEqual(['main', 'analytics'])
    })

    it('lists the branch of the environment, and leaves out a database that has none there', () => {
      const preview = run(['rotate', 'preview', '--apply'])
      expectNeedsYes(preview)
      expect(listed(preview.out)).toEqual(['main'])
      expect(preview.out).toContain('Neon branch br-main-preview:')

      const staging = run(['rotate', 'staging', '--apply'])
      expectNeedsYes(staging)
      expect(listed(staging.out)).toEqual(['staging-secret'])
    })

    it('exits 1 with nothing selected that can be rotated', () => {
      const result = run(['rotate', 'preview', '--apply', '--mode', 'secrets'])
      expectNeedsYes(result)
      expect(result.out).toContain('Nothing to rotate in preview.')
    })

    it('--due --apply lists only what is due', () => {
      writeFileSync(state, JSON.stringify({ lastRotated: { 'production/main': recent() } }))
      const result = run(['rotate', 'production', '--due', '--apply'])
      expect(result.out).toContain(`Error: ${NEEDS_YES}`)
      expect(result.code).toBe(1)
      expect(result.out).toMatch(/due in production: analytics, session-secret$/m)
      expect(listed(result.out)).toEqual(['analytics', 'session-secret'])
      expect(recordedCalls()).toEqual([])
      expect(Object.keys(JSON.parse(readFileSync(state, 'utf-8')).lastRotated)).toEqual(['production/main'])
    })

    it('--due --apply with nothing due exits 1 too, so a cron line without --yes fails on its first run', () => {
      const all = { 'production/main': recent(), 'production/analytics': recent(), 'production/session-secret': recent() }
      writeFileSync(state, JSON.stringify({ lastRotated: all }))
      const result = run(['rotate', 'production', '--due', '--apply'])
      expect(result.out).toContain('nothing due for rotation in production')
      expect(result.out).toContain(`Error: ${NEEDS_YES}`)
      expect(result.code).toBe(1)
      expect(recordedCalls()).toEqual([])
    })

    it('EM_SCHEDULED alone does not stand in for --yes', () => {
      approveSnapshot()
      expectNeedsYes(run(['rotate', 'production', '--due', '--apply'], { EM_SCHEDULED: '1' }))
    })

    // The notifier is only started on macOS.
    it.runIf(process.platform === 'darwin')('--notify says that the command needs --yes', () => {
      approveSnapshot()
      const result = run(['rotate', 'production', '--due', '--apply', '--notify'], { EM_SCHEDULED: '1' })
      expect(result.code).toBe(1)
      const made = recordedCalls()
      expect(made).toHaveLength(1)
      expect(made[0]).toMatch(/^osascript /)
      expect(made[0]).toContain('Nothing rotated in production: the command needs --yes. See the log.')
    })

    it('without --notify starts no notifier', () => {
      approveSnapshot()
      // The refusal shows that the command ran; an empty record of calls alone would not.
      expectNeedsYes(run(['rotate', 'production', '--due', '--apply'], { EM_SCHEDULED: '1' }))
    })
  })

  describe('with --yes', () => {
    it('rotates what it lists, without a question', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes'], CREDENTIALS)
      expect(code).toBe(0)
      expect(out).not.toContain('--yes')
      expect(out).not.toContain('[y/N]')
      expect(listed(out)).toEqual(['main', 'analytics', 'session-secret'])
      // The list comes before anything is rotated.
      expect(out.indexOf('About to rotate in production:')).toBeLessThan(out.indexOf('Rotation Summary'))
      expect(out).toMatch(/^\+ main\/production\s+ok\s+branch br-main-prod$/m)
      expect(out).toMatch(/^\+ analytics\/production\s+ok\s+branch br-analytics-prod$/m)
      expect(out).toMatch(/^\+ session-secret\/production\s+ok$/m)
      expect(out).toMatch(/^~ manual-key\/production\s+skipped/m)

      const made = recordedCalls()
      expect(made.filter((c) => c.startsWith('op item edit')).map((c) => c.split(' ')[3]))
        .toEqual(['main-item', 'analytics-item', 'session-item'])
      expect(made.filter((c) => c.includes('/reset_password'))).toHaveLength(2)
      expect(Object.keys(JSON.parse(readFileSync(state, 'utf-8')).lastRotated))
        .toEqual(['production/main', 'production/analytics', 'production/session-secret'])
    })

    it('reads the credentials only after the list is printed', () => {
      // No NEON_API_KEY in the environment: op is asked for it, and its stub answers nothing.
      const { code, out } = run(['rotate', 'production', '--apply', '--yes'])
      expect(listed(out)).toEqual(['main', 'analytics', 'session-secret'])
      expect(recordedCalls()[0]).toBe('op read op://My Vault/Neon/credential')
      expect(out).toContain('NEON_API_KEY is required')
      expect(code).toBe(1)
    })

    it('--due --apply --yes with nothing due exits 0 and contacts nothing, as --due --apply did', () => {
      const all = { 'production/main': recent(), 'production/analytics': recent(), 'production/session-secret': recent() }
      writeFileSync(state, JSON.stringify({ lastRotated: all }))
      const { code, out } = run(['rotate', 'production', '--due', '--apply', '--yes'])
      expect(code).toBe(0)
      expect(out).toContain('nothing due for rotation in production')
      expect(out).not.toContain('--yes')
      expect(recordedCalls()).toEqual([])
    })

    it('--due --apply --yes rotates what is due', () => {
      writeFileSync(state, JSON.stringify({ lastRotated: { 'production/main': recent(), 'production/analytics': recent() } }))
      const { code, out } = run(['rotate', 'production', '--due', '--apply', '--yes'], CREDENTIALS)
      expect(code).toBe(0)
      expect(listed(out)).toEqual(['session-secret'])
      expect(recordedCalls().filter((c) => c.startsWith('op item edit')).map((c) => c.split(' ')[3])).toEqual(['session-item'])
    })

    it('goes ahead with nothing that can be rotated, as --apply did', () => {
      const { code, out } = run(['rotate', 'preview', '--apply', '--yes', '--mode', 'secrets'], CREDENTIALS)
      expect(code).toBe(0)
      expect(out).toContain('Nothing to rotate in preview.')
      expect(out).toContain('Rotation Summary')
      expect(recordedCalls()).toEqual([])
    })

    it('does not turn a preview into a rotation', () => {
      const { code, out } = run(['rotate', 'production', '--yes'], CREDENTIALS)
      expect(code).toBe(0)
      expect(out).toMatch(/^~ main\/production\s+dry-run/m)
      expect(out).not.toContain('About to rotate')
      expect(recordedCalls()).toEqual([])
      expect(existsSync(state)).toBe(false)
    })
  })

  describe('a preview', () => {
    it('needs no --yes and prints no list of its own', () => {
      const { code, out } = run(['rotate', 'production'], CREDENTIALS)
      expect(code).toBe(0)
      expect(out).toContain('Rotation Summary')
      expect(out).not.toContain('About to rotate')
      expect(out).not.toContain('--yes')
      expect(recordedCalls()).toEqual([])
    })
  })

  describe('a command that is refused for another reason', () => {
    it('says that reason, not that it needs --yes', () => {
      const env = run(['rotate', 'prod', '--apply'])
      expect(env.out).toContain('"prod" is not an environment in rotation.yaml')
      expect(env.out).not.toContain('--yes')
      expect(env.code).toBe(1)

      const name = run(['rotate', 'production', '--apply', '--secret', 'no-such-name'])
      expect(name.out).toContain('--secret "no-such-name" is not a secret in rotation.yaml')
      expect(name.out).not.toContain('--yes')
      expect(name.code).toBe(1)
    })
  })

  describe('help', () => {
    it('rotate --help documents --yes and says that --apply asks', () => {
      const { out } = run(['rotate', '--help'])
      const help = out.replace(/\s+/g, ' ')
      expect(help).toContain('--apply Actually rotate (default is dry-run); asks first unless --yes')
      expect(help).toContain('--yes With --apply: rotate without asking. Required when not run from a terminal (cron, CI, a pipe)')
    })

    it('the schedule help shows the command with --yes', () => {
      // The help is wrapped to the width of the output.
      const unwrapped = (out: string) => out.replace(/\s+/g, ' ')
      expect(unwrapped(run(['--help']).out)).toContain('rotate <env> --due --apply --yes')
      expect(unwrapped(run(['schedule', '--help']).out)).toContain('rotate <env> --due --apply --yes')
    })
  })
})
