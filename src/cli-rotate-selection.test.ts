import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js')

// Two databases and two secrets, all with an interval, none ever rotated: all
// four are due. NEON_API_KEY comes from 1Password unless the environment has it.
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
    neon: { projectId: "proj-analytics", productionBranchId: "br-analytics-prod", previewBranchId: "br-analytics-preview", roleName: app_user }
    onePassword: { itemId: "analytics-item", field: "connection_string" }
secrets:
  - name: session-secret
    type: random
    rotationIntervalDays: 30
    onePassword: { itemId: "session-item", field: "session_secret" }
    environments: [production]
  - name: api-key
    type: random
    rotationIntervalDays: 30
    onePassword: { itemId: "api-item", field: "api_key" }
    environments: [production]
`

// Stand-ins that record what the CLI reaches for. `op` and `gh` are scripts
// in the only PATH directory; fetch is replaced before the CLI loads and
// answers as the Neon API would, so nothing here can reach a real service.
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

describe('rotate: what --service, --secret and --mode select', () => {
  let repo: string
  let calls: string
  let state: string

  /** Runs the CLI. Without `neonKey`, a run that loads credentials asks `op` for it. */
  function run(args: string[], neonKey?: string): { code: number; out: string } {
    const env: Record<string, string> = {
      PATH: join(repo, 'bin'),
      // Whatever a command would keep in the home directory stays in the temporary one.
      HOME: repo,
      EM_STATE_FILE: state,
      EM_DATA_HOME: join(repo, 'data'),
      EM_TEST_CALLS: calls,
    }
    if (neonKey) env.NEON_API_KEY = neonKey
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

  /** Every call to op, gh or the network, in order. */
  function recordedCalls(): string[] {
    return existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n') : []
  }

  /** The names in the rotation summary, in order. */
  function summary(out: string): string[] {
    return [...out.matchAll(/^[+x~] (\S+)\/production\s+(\S+)/gm)].map((m) => `${m[1]} ${m[2]}`)
  }

  function expectRefused(result: { code: number; out: string }, message: string): void {
    expect(result.out).toContain(message)
    expect(result.code).toBe(1)
    expect(result.out).not.toContain('Rotation Summary')
    expect(recordedCalls()).toEqual([])
    expect(existsSync(state)).toBe(false)
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'em-select-'))
    calls = join(repo, 'calls.log')
    state = join(repo, 'state.json')
    mkdirSync(join(repo, '.environment-manager'))
    writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), ROTATION_YAML)
    writeFileSync(join(repo, 'fetch-stub.mjs'), FETCH_STUB)
    mkdirSync(join(repo, 'bin'))
    for (const tool of ['op', 'gh']) {
      writeFileSync(join(repo, 'bin', tool), TOOL_STUB(tool))
      chmodSync(join(repo, 'bin', tool), 0o755)
    }
  })

  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  describe('preview', () => {
    it('--secret lists only that secret', () => {
      const { code, out } = run(['rotate', 'production', '--secret', 'session-secret'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['session-secret dry-run'])
    })

    it('--service lists only that database', () => {
      const { code, out } = run(['rotate', 'production', '--service', 'analytics'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['analytics dry-run'])
    })

    it('both flags list only those two', () => {
      const { code, out } = run(['rotate', 'production', '--service', 'main', '--secret', 'api-key'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['main dry-run', 'api-key dry-run'])
    })

    it('without a name flag lists everything, as before', () => {
      const { code, out } = run(['rotate', 'production'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['main dry-run', 'analytics dry-run', 'session-secret dry-run', 'api-key dry-run'])
    })

    it('--mode db lists every database and no secret, as before', () => {
      const { code, out } = run(['rotate', 'production', '--mode', 'db'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['main dry-run', 'analytics dry-run'])
    })

    it('--mode secrets lists every secret and no database, as before', () => {
      const { code, out } = run(['rotate', 'production', '--mode', 'secrets'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['session-secret dry-run', 'api-key dry-run'])
    })

    it('changes nothing', () => {
      const { code, out } = run(['rotate', 'production'], 'x')
      // The four lines show that the command ran; an empty record of calls alone would not.
      expect(code).toBe(0)
      expect(summary(out)).toHaveLength(4)
      expect(recordedCalls().filter((c) => !c.startsWith('gh auth token'))).toEqual([])
      expect(existsSync(state)).toBe(false)
    })
  })

  describe('--apply', () => {
    it('--secret rotates only that secret and resets no database password', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--skip-sync', '--secret', 'session-secret'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['session-secret ok'])
      const made = recordedCalls().filter((c) => !c.startsWith('gh auth token'))
      expect(made).toHaveLength(1)
      expect(made[0]).toMatch(/^op item edit session-item session_secret\[concealed\]=/)
      expect(Object.keys(JSON.parse(readFileSync(state, 'utf-8')).lastRotated)).toEqual(['production/session-secret'])
    })

    it('--service rotates only that database and no secret', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--skip-sync', '--service', 'main'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['main ok'])
      const made = recordedCalls().filter((c) => !c.startsWith('gh auth token'))
      expect(made).toHaveLength(3)
      expect(made[0]).toContain('fetch POST https://console.neon.tech/api/v2/projects/proj-main/branches/br-main-prod/roles/app_user/reset_password')
      expect(made[1]).toContain('/projects/proj-main/connection_uri')
      expect(made[2]).toMatch(/^op item edit main-item connection_string\[concealed\]=/)
      expect(Object.keys(JSON.parse(readFileSync(state, 'utf-8')).lastRotated)).toEqual(['production/main'])
    })

    it('both flags rotate only those two', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--skip-sync', '--service', 'analytics', '--secret', 'api-key'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['analytics ok', 'api-key ok'])
      const made = recordedCalls().filter((c) => !c.startsWith('gh auth token'))
      expect(made.filter((c) => c.startsWith('op item edit')).map((c) => c.split(' ')[3])).toEqual(['analytics-item', 'api-item'])
      expect(made.filter((c) => c.startsWith('fetch')).every((c) => c.includes('/projects/proj-analytics/'))).toBe(true)
      expect(Object.keys(JSON.parse(readFileSync(state, 'utf-8')).lastRotated))
        .toEqual(['production/analytics', 'production/api-key'])
    })

    /** The 1Password items written and the Neon projects called, in order. */
    function touched(): { items: string[]; projects: string[] } {
      const made = recordedCalls()
      return {
        items: made.filter((c) => c.startsWith('op item edit')).map((c) => c.split(' ')[3]),
        projects: [...new Set(made.filter((c) => c.startsWith('fetch')).map((c) => c.match(/\/projects\/([^/]+)\//)?.[1] ?? c))],
      }
    }

    it('without a name flag rotates everything, as before', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--skip-sync'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['main ok', 'analytics ok', 'session-secret ok', 'api-key ok'])
      expect(touched()).toEqual({
        items: ['main-item', 'analytics-item', 'session-item', 'api-item'],
        projects: ['proj-main', 'proj-analytics'],
      })
    })

    it('--mode db rotates every database and no secret, as before', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--skip-sync', '--mode', 'db'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['main ok', 'analytics ok'])
      expect(touched()).toEqual({ items: ['main-item', 'analytics-item'], projects: ['proj-main', 'proj-analytics'] })
    })

    it('--mode secrets rotates every secret and no database, as before', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--skip-sync', '--mode', 'secrets'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['session-secret ok', 'api-key ok'])
      expect(touched()).toEqual({ items: ['session-item', 'api-item'], projects: [] })
    })

    it('a --mode of the same kind as the name flag changes nothing', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--skip-sync', '--mode', 'secrets', '--secret', 'api-key'], 'x')
      expect(code).toBe(0)
      expect(summary(out)).toEqual(['api-key ok'])
      expect(touched()).toEqual({ items: ['api-item'], projects: [] })
    })
  })

  describe('a selection that cannot be meant is refused before any credential is loaded', () => {
    it('an unknown --secret', () => {
      expectRefused(
        run(['rotate', 'production', '--apply', '--secret', 'no-such-name']),
        '--secret "no-such-name" is not a secret in rotation.yaml (secrets: session-secret, api-key)',
      )
    })

    it('an unknown --service', () => {
      expectRefused(
        run(['rotate', 'production', '--apply', '--service', 'no-such-name']),
        '--service "no-such-name" is not a database in rotation.yaml (databases: main, analytics)',
      )
    })

    it('an unknown name beside a valid one', () => {
      expectRefused(
        run(['rotate', 'production', '--apply', '--service', 'main', '--secret', 'typo']),
        '--secret "typo" is not a secret in rotation.yaml',
      )
    })

    it('an unknown --mode value', () => {
      expectRefused(
        run(['rotate', 'production', '--apply', '--mode', 'database']),
        '--mode must be db, secrets or all, not "database"',
      )
    })

    it('--mode db with --secret', () => {
      expectRefused(
        run(['rotate', 'production', '--apply', '--mode', 'db', '--secret', 'session-secret']),
        '--mode db selects no secret, so it cannot be combined with --secret',
      )
    })

    it('--mode secrets with --service', () => {
      expectRefused(
        run(['rotate', 'production', '--apply', '--mode', 'secrets', '--service', 'main']),
        '--mode secrets selects no database, so it cannot be combined with --service',
      )
    })

    it('an unknown name with --due, before the due check', () => {
      expectRefused(
        run(['rotate', 'production', '--due', '--apply', '--secret', 'no-such-name']),
        '--secret "no-such-name" is not a secret in rotation.yaml',
      )
    })

    it('in a preview too', () => {
      expectRefused(
        run(['rotate', 'production', '--secret', 'no-such-name']),
        '--secret "no-such-name" is not a secret in rotation.yaml',
      )
    })
  })

  describe('--due narrows the selection', () => {
    const recent = () => new Date().toISOString()

    it('a named secret that is not due gives "nothing due", though the databases are due', () => {
      writeFileSync(state, JSON.stringify({ lastRotated: { 'production/session-secret': recent() } }))
      const { code, out } = run(['rotate', 'production', '--due', '--apply', '--yes', '--secret', 'session-secret'])
      expect(code).toBe(0)
      expect(out).toContain('nothing due for rotation in production')
      expect(recordedCalls()).toEqual([])
    })

    it('a named database that is not due gives "nothing due", though the secrets are due', () => {
      writeFileSync(state, JSON.stringify({ lastRotated: { 'production/main': recent() } }))
      const { code, out } = run(['rotate', 'production', '--due', '--apply', '--yes', '--service', 'main'])
      expect(code).toBe(0)
      expect(out).toContain('nothing due for rotation in production')
      expect(recordedCalls()).toEqual([])
    })

    it('a named secret that is due is the only thing selected', () => {
      const { code, out } = run(['rotate', 'production', '--due', '--secret', 'api-key'], 'x')
      expect(code).toBe(0)
      expect(out).toMatch(/due in production: api-key$/m)
      expect(summary(out)).toEqual(['api-key dry-run'])
    })

    it('without a name flag selects every due database and secret, as before', () => {
      writeFileSync(state, JSON.stringify({ lastRotated: { 'production/main': recent(), 'production/api-key': recent() } }))
      const { code, out } = run(['rotate', 'production', '--due'], 'x')
      expect(code).toBe(0)
      expect(out).toMatch(/due in production: analytics, session-secret$/m)
      expect(summary(out)).toEqual(['analytics dry-run', 'session-secret dry-run'])
    })
  })
})
