import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js')

// One database with a production and a preview branch, and one secret that
// also lists `staging`: the database has no branch for that environment.
const ROTATION_YAML = `
toolEnv:
  NEON_API_KEY: "op://My Vault/Neon/credential"
databases:
  - name: main
    rotationIntervalDays: 90
    neon: { projectId: "proj-main", productionBranchId: "br-main-prod", previewBranchId: "br-main-preview", roleName: app_user }
    onePassword: { itemId: "main-item", field: "connection_string" }
secrets:
  - name: session-secret
    type: random
    rotationIntervalDays: 30
    onePassword: { itemId: "session-item", field: "session_secret" }
    environments: [production, preview, staging]
`

// The same database written with neon.branches: its production environment is
// called `live`, and `staging` uses the same branch.
const BRANCHES_YAML = `
toolEnv:
  NEON_API_KEY: "op://My Vault/Neon/credential"
databases:
  - name: main
    rotationIntervalDays: 90
    neon:
      projectId: "proj-main"
      branches: { live: "br-main-live", staging: "br-main-live", preview: "br-main-preview" }
      roleName: app_user
    onePassword: { itemId: "main-item", field: "connection_string" }
secrets:
  - name: session-secret
    type: random
    rotationIntervalDays: 30
    onePassword: { itemId: "session-item", field: "session_secret" }
    environments: [live]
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

describe('environment names', () => {
  let repo: string
  let calls: string
  let state: string

  /** Runs the CLI. `path` replaces the directory that holds the op and gh stand-ins. */
  function run(args: string[], opts: { neonKey?: string; path?: string } = {}): { code: number; out: string } {
    const env: Record<string, string> = {
      PATH: opts.path ?? join(repo, 'bin'),
      // Whatever a command would keep in the home directory stays in the temporary one.
      HOME: repo,
      EM_STATE_FILE: state,
      EM_DATA_HOME: join(repo, 'data'),
      EM_TEST_CALLS: calls,
    }
    if (opts.neonKey) env.NEON_API_KEY = opts.neonKey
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

  /** Every call to op or the network, in order. `gh auth token` only reads the local login. */
  function recordedCalls(): string[] {
    const all = existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n') : []
    return all.filter((c) => !c.startsWith('gh auth token'))
  }

  /** The rows of the rotation summary for `env`, in order. */
  function summary(out: string, env: string): string[] {
    return [...out.matchAll(new RegExp(`^[+x~] (\\S+)/${env}\\s+(\\S+)`, 'gm'))].map((m) => `${m[1]} ${m[2]}`)
  }

  function rotatedKeys(): string[] {
    return Object.keys(JSON.parse(readFileSync(state, 'utf-8')).lastRotated)
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'em-envs-'))
    calls = join(repo, 'calls.log')
    state = join(repo, 'state.json')
    mkdirSync(join(repo, '.environment-manager'))
    useConfig(ROTATION_YAML)
    writeFileSync(join(repo, 'fetch-stub.mjs'), FETCH_STUB)
    mkdirSync(join(repo, 'bin'))
    for (const tool of ['op', 'gh']) {
      writeFileSync(join(repo, 'bin', tool), TOOL_STUB(tool))
      chmodSync(join(repo, 'bin', tool), 0o755)
    }
  })

  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  describe('a name rotation.yaml does not use is refused before any credential is read', () => {
    const MESSAGE = '"prod" is not an environment in rotation.yaml (environments: production, preview, staging)'

    function expectRefused(result: { code: number; out: string }, message = MESSAGE): void {
      expect(result.out).toContain(message)
      expect(result.code).toBe(1)
      expect(result.out).not.toContain('Rotation Summary')
      // Not even `gh auth token`: nothing was started at all.
      expect(existsSync(calls)).toBe(false)
      expect(existsSync(state)).toBe(false)
    }

    it('rotate --apply', () => {
      expectRefused(run(['rotate', 'prod', '--apply']))
    })

    it('rotate --apply with a Neon key in the environment', () => {
      expectRefused(run(['rotate', 'prod', '--apply'], { neonKey: 'x' }))
    })

    it('rotate, in a preview too', () => {
      expectRefused(run(['rotate', 'prod']))
    })

    it('rotate --due --apply, before the due check finds everything due', () => {
      const result = run(['rotate', 'prod', '--due', '--apply'])
      expectRefused(result)
      expect(result.out).not.toContain('due in prod')
    })

    it('rotate with a name flag', () => {
      expectRefused(run(['rotate', 'prod', '--apply', '--service', 'main']))
    })

    it('sync, with and without --apply', () => {
      expectRefused(run(['sync', 'prod']))
      expectRefused(run(['sync', 'prod', '--apply']))
    })

    it('verify', () => {
      expectRefused(run(['verify', 'prod']))
    })

    it('record', () => {
      expectRefused(run(['record', 'prod', 'session-secret']))
    })

    it('schedule install', () => {
      // No op or gh on PATH: an install that got past the name would stop there.
      expectRefused(run(['schedule', 'install', 'prod'], { path: '' }))
      expect(existsSync(join(repo, 'data'))).toBe(false)
    })

    it('a name that differs only in case', () => {
      expectRefused(
        run(['rotate', 'Production', '--apply']),
        '"Production" is not an environment in rotation.yaml (environments: production, preview, staging)',
      )
    })

    it('lists the neon.branches keys among the names', () => {
      useConfig(BRANCHES_YAML)
      expectRefused(
        run(['rotate', 'prod', '--apply']),
        '"prod" is not an environment in rotation.yaml (environments: production, preview, live, staging)',
      )
    })
  })

  describe('a name only a secret lists', () => {
    it('rotate --apply rotates that secret and no database', () => {
      const { code, out } = run(['rotate', 'staging', '--apply', '--yes'], { neonKey: 'x' })
      expect(code).toBe(0)
      expect(summary(out, 'staging')).toEqual(['main skipped', 'session-secret ok'])
      expect(out).toMatch(/^~ main\/staging\s+skipped\s+no Neon branch for "staging"$/m)
      const made = recordedCalls()
      expect(made).toHaveLength(1)
      expect(made[0]).toMatch(/^op item edit session-item session_secret\[concealed\]=/)
      expect(rotatedKeys()).toEqual(['staging/session-secret'])
    })

    it('the preview shows the database as left out', () => {
      const { code, out } = run(['rotate', 'staging'], { neonKey: 'x' })
      expect(code).toBe(0)
      expect(summary(out, 'staging')).toEqual(['main skipped', 'session-secret dry-run'])
      expect(recordedCalls()).toEqual([])
    })

    it('--due does not find the database due, though it was never rotated there', () => {
      const { code, out } = run(['rotate', 'staging', '--due', '--apply', '--yes'], { neonKey: 'x' })
      expect(code).toBe(0)
      expect(out).toMatch(/due in staging: session-secret$/m)
      expect(summary(out, 'staging')).toEqual(['session-secret ok'])
      expect(recordedCalls().filter((c) => c.startsWith('fetch'))).toEqual([])
      expect(rotatedKeys()).toEqual(['staging/session-secret'])
    })

    it('--due with nothing else due contacts nothing', () => {
      writeFileSync(state, JSON.stringify({ lastRotated: { 'staging/session-secret': new Date().toISOString() } }))
      const { code, out } = run(['rotate', 'staging', '--due', '--apply', '--yes'])
      expect(code).toBe(0)
      expect(out).toContain('nothing due for rotation in staging')
      expect(existsSync(calls)).toBe(false)
    })

    it('--service names the database, and it is still left out', () => {
      const { code, out } = run(['rotate', 'staging', '--apply', '--yes', '--service', 'main'], { neonKey: 'x' })
      expect(code).toBe(0)
      expect(summary(out, 'staging')).toEqual(['main skipped'])
      expect(recordedCalls()).toEqual([])
      expect(existsSync(state)).toBe(false)
    })

    it('record accepts it', () => {
      const { code, out } = run(['record', 'staging', 'session-secret'])
      expect(code).toBe(0)
      expect(out).toContain('Recorded session-secret as rotated in staging now.')
      expect(rotatedKeys()).toEqual(['staging/session-secret'])
    })

    it('schedule install accepts it, and goes on to look for op', () => {
      const { code, out } = run(['schedule', 'install', 'staging'], { path: '' })
      expect(code).toBe(1)
      expect(out).not.toContain('is not an environment')
      // It stops at the first thing it needs: launchd, or op on the empty PATH.
      expect(out).toContain(process.platform === 'darwin' ? 'op is not on PATH' : 'macOS-only')
      expect(existsSync(join(repo, 'Library'))).toBe(false)
    })
  })

  describe('production and preview, as before', () => {
    it('production resets the productionBranchId branch and writes the base field', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--skip-sync', '--service', 'main'], { neonKey: 'x' })
      expect(code).toBe(0)
      expect(out).toMatch(/^\+ main\/production\s+ok\s+branch br-main-prod$/m)
      const made = recordedCalls()
      expect(made).toHaveLength(3)
      expect(made[0]).toBe('fetch POST https://console.neon.tech/api/v2/projects/proj-main/branches/br-main-prod/roles/app_user/reset_password')
      expect(made[1]).toContain('/projects/proj-main/connection_uri?branch_id=br-main-prod&')
      expect(made[2]).toMatch(/^op item edit main-item connection_string\[concealed\]=/)
      expect(rotatedKeys()).toEqual(['production/main'])
    })

    it('preview resets the previewBranchId branch and writes the _preview field', () => {
      const { code, out } = run(['rotate', 'preview', '--apply', '--yes', '--skip-sync', '--service', 'main'], { neonKey: 'x' })
      expect(code).toBe(0)
      expect(out).toMatch(/^\+ main\/preview\s+ok\s+branch br-main-preview$/m)
      const made = recordedCalls()
      expect(made).toHaveLength(3)
      expect(made[0]).toBe('fetch POST https://console.neon.tech/api/v2/projects/proj-main/branches/br-main-preview/roles/app_user/reset_password')
      expect(made[1]).toContain('/projects/proj-main/connection_uri?branch_id=br-main-preview&')
      expect(made[2]).toMatch(/^op item edit main-item connection_string_preview\[concealed\]=/)
      expect(rotatedKeys()).toEqual(['preview/main'])
    })

    it('rotate without a name flag selects the database and the secret', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--skip-sync'], { neonKey: 'x' })
      expect(code).toBe(0)
      expect(summary(out, 'production')).toEqual(['main ok', 'session-secret ok'])
    })

    it('the dry run prints the branch', () => {
      const production = run(['rotate', 'production'], { neonKey: 'x' })
      expect(production.out).toMatch(/^~ main\/production\s+dry-run\s+branch br-main-prod$/m)
      expect(production.out).toMatch(/^~ session-secret\/production\s+dry-run$/m)
      const preview = run(['rotate', 'preview'], { neonKey: 'x' })
      expect(preview.out).toMatch(/^~ main\/preview\s+dry-run\s+branch br-main-preview$/m)
      expect(recordedCalls()).toEqual([])
    })
  })

  describe('neon.branches', () => {
    beforeEach(() => useConfig(BRANCHES_YAML))

    it('rotates the branch of its own environment and writes the base field', () => {
      const { code, out } = run(['rotate', 'live', '--apply', '--yes', '--skip-sync'], { neonKey: 'x' })
      expect(code).toBe(0)
      expect(summary(out, 'live')).toEqual(['main ok', 'session-secret ok'])
      const made = recordedCalls()
      expect(made[0]).toBe('fetch POST https://console.neon.tech/api/v2/projects/proj-main/branches/br-main-live/roles/app_user/reset_password')
      expect(made[1]).toContain('/projects/proj-main/connection_uri?branch_id=br-main-live&')
      expect(made[2]).toMatch(/^op item edit main-item connection_string\[concealed\]=/)
      expect(rotatedKeys()).toEqual(['live/main', 'live/session-secret'])
    })

    it('takes preview from the map', () => {
      const { code } = run(['rotate', 'preview', '--apply', '--yes', '--skip-sync'], { neonKey: 'x' })
      expect(code).toBe(0)
      const made = recordedCalls()
      expect(made[0]).toContain('/branches/br-main-preview/roles/app_user/reset_password')
      expect(made[2]).toMatch(/^op item edit main-item connection_string_preview\[concealed\]=/)
    })

    it('the dry run prints the branch of an environment that shares one', () => {
      const { code, out } = run(['rotate', 'staging'], { neonKey: 'x' })
      expect(code).toBe(0)
      expect(out).toMatch(/^~ main\/staging\s+dry-run\s+branch br-main-live$/m)
    })

    it('--due finds the database due in an environment that has a branch', () => {
      const { code, out } = run(['rotate', 'staging', '--due'], { neonKey: 'x' })
      expect(code).toBe(0)
      expect(out).toMatch(/due in staging: main$/m)
    })

    it('production has no branch here, and falls back to none', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--skip-sync'], { neonKey: 'x' })
      expect(code).toBe(0)
      expect(summary(out, 'production')).toEqual(['main skipped'])
      expect(recordedCalls()).toEqual([])
    })
  })

  describe('rotation.yaml is refused before any credential is read', () => {
    function expectInvalid(result: { code: number; out: string }, message: string): void {
      expect(result.out).toMatch(/config validation failed/i)
      expect(result.out).toContain(message)
      expect(result.code).toBe(1)
      expect(existsSync(calls)).toBe(false)
      expect(existsSync(state)).toBe(false)
    }

    it('when an idp-client secret lists an environment its idpDatabase has no branch for', () => {
      useConfig(`${ROTATION_YAML}
  - name: web-client-secret
    type: idp-client
    oidcClientId: web-app
    idpDatabase: main
    onePassword: { itemId: "oidc-item", field: "web_client_secret" }
    environments: [production, staging]
`)
      const message = 'secret "web-client-secret": lists the environment "staging", but its idpDatabase "main" has no Neon branch for it'
      expectInvalid(run(['rotate', 'staging', '--apply']), message)
      expectInvalid(run(['sync', 'staging', '--apply']), message)
      expectInvalid(run(['verify', 'production']), message)
    })

    it('when two environments of a database have different branches and one 1Password field', () => {
      useConfig(BRANCHES_YAML.replace('staging: "br-main-live"', 'staging: "br-main-staging"'))
      const message = 'database "main": environments live (br-main-live) and staging (br-main-staging) would write the connection strings of different branches to the one 1Password field "connection_string"'
      expectInvalid(run(['rotate', 'staging', '--apply']), message)
      expectInvalid(run(['sync', 'live']), message)
    })
  })
})
