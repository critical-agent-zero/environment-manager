import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js')

// A database and a secret, both due. `SECRET_KEYS` is replaced to break the secret.
const SECRET_KEYS = `    github:
      - { owner: my-org, repo: my-app, secretName: SESSION_SECRET }
    environments: [production]`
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
${SECRET_KEYS}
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

describe('rotation.yaml is validated by every command that loads it', () => {
  let repo: string
  let calls: string
  let state: string

  /** Runs the CLI. `path` replaces the directory that holds the op and gh stand-ins. */
  function run(args: string[], opts: { path?: string } = {}): { code: number; out: string } {
    const env: Record<string, string> = {
      PATH: opts.path ?? join(repo, 'bin'),
      // Whatever a command would keep in the home directory stays in the temporary one.
      HOME: repo,
      EM_STATE_FILE: state,
      EM_DATA_HOME: join(repo, 'data'),
      EM_TEST_CALLS: calls,
      NEON_API_KEY: 'x',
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

  /** Writes rotation.yaml with the secret's last keys replaced. */
  function useSecretKeys(keys: string): void {
    writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), ROTATION_YAML.replace(SECRET_KEYS, keys))
  }

  /** Refused with `message`, and nothing was started, contacted or written. */
  function expectInvalid(result: { code: number; out: string }, message: string): void {
    expect(result.out).toMatch(/config validation failed/i)
    expect(result.out).toContain(`  x ${message}`)
    expect(result.code).toBe(1)
    expect(result.out).not.toMatch(/^\s+at /m)
    // Not even `gh auth token`: no op, no gh, no request.
    expect(existsSync(calls)).toBe(false)
    expect(existsSync(state)).toBe(false)
    expect(existsSync(join(repo, 'data'))).toBe(false)
    expect(existsSync(join(repo, 'Library'))).toBe(false)
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'em-valid-'))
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

  describe('a secret without `environments`', () => {
    const MESSAGE = 'secret "session-secret": environments must be a list of environment names'

    beforeEach(() => useSecretKeys(`    github:
      - { owner: my-org, repo: my-app, secretName: SESSION_SECRET }`))

    it('rotate --apply stops before the database is rotated, not after it', () => {
      expectInvalid(run(['rotate', 'production', '--apply']), MESSAGE)
    })

    it('rotate, in a preview and with --due', () => {
      expectInvalid(run(['rotate', 'production']), MESSAGE)
      expectInvalid(run(['rotate', 'production', '--due', '--apply']), MESSAGE)
    })

    it('sync and verify', () => {
      expectInvalid(run(['sync', 'production', '--apply']), MESSAGE)
      expectInvalid(run(['verify', 'production']), MESSAGE)
    })

    it('record', () => {
      expectInvalid(run(['record', 'production', 'main']), MESSAGE)
    })

    it('schedule install, before it copies rotation.yaml or installs anything', () => {
      // No op or gh on PATH: an install that got past the config would stop there.
      expectInvalid(run(['schedule', 'install', 'production'], { path: '' }), MESSAGE)
    })

    it('schedule status', () => {
      expectInvalid(run(['schedule', 'status', 'production'], { path: '' }), MESSAGE)
    })
  })

  describe('an identifier that would change the request', () => {
    it('a GitHub repository that climbs out of its path segment', () => {
      useSecretKeys(`    github:
      - { owner: my-org, repo: "../other-org/other-app", secretName: SESSION_SECRET }
    environments: [production]`)
      const message = 'secret "session-secret": github[0].repo "../other-org/other-app" may only contain letters, digits, ".", "_" and "-", and cannot be "." or ".."'
      expectInvalid(run(['sync', 'production', '--apply']), message)
      expectInvalid(run(['verify', 'production']), message)
      expectInvalid(run(['rotate', 'production', '--apply']), message)
      expectInvalid(run(['record', 'production', 'session-secret']), message)
    })

    it('a 1Password item that op would read as an option', () => {
      writeFileSync(
        join(repo, '.environment-manager', 'rotation.yaml'),
        ROTATION_YAML.replace('itemId: "session-item"', 'itemId: "--vault=Other"'),
      )
      expectInvalid(
        run(['rotate', 'production', '--apply']),
        'secret "session-secret": onePassword.itemId "--vault=Other" cannot start with "-", which `op` would read as an option',
      )
    })

    it('a settings file outside the repository', () => {
      useSecretKeys(`    opServiceAccount: { settingsLocalPath: "../settings.local.json" }
    environments: [production]`)
      expectInvalid(
        run(['sync', 'production', '--apply']),
        'secret "session-secret": opServiceAccount.settingsLocalPath "../settings.local.json" must be a relative path to a file inside the repository',
      )
    })

    it('lists every problem at once', () => {
      useSecretKeys(`    github:
      - { owner: "..", repo: my-app, secretName: 1SECRET }
    environments: production`)
      const { code, out } = run(['verify', 'production'])
      expect(code).toBe(1)
      expect(out).toContain('  x secret "session-secret": environments must be a list of environment names')
      expect(out).toContain('  x secret "session-secret": github[0].owner ".." may only contain')
      expect(out).toContain('  x secret "session-secret": github[0].secretName "1SECRET" may only contain')
    })
  })

  // A rotation would put the new secret in 1Password and could write it to no database.
  describe('an idp-client secret that no database of the file can take', () => {
    /** Adds an idp-client secret with these keys to rotation.yaml. */
    function useIdpClient(keys: string): void {
      writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), `${ROTATION_YAML}  - name: web-client-secret
    type: idp-client
${keys}
    onePassword: { itemId: "oidc-item", field: "web_client_secret" }
    environments: [production]
`)
    }

    it('an idpDatabase that is not the name of a database', () => {
      useIdpClient('    oidcClientId: web-app\n    idpDatabase: mian')
      const message = 'secret "web-client-secret": idpDatabase "mian" is not a database in rotation.yaml (databases: "main")'
      expectInvalid(run(['rotate', 'production', '--apply']), message)
      expectInvalid(run(['sync', 'production', '--apply']), message)
    })

    it('no idpDatabase, or no oidcClientId', () => {
      useIdpClient('    oidcClientId: web-app')
      expectInvalid(run(['rotate', 'production', '--apply']), 'secret "web-client-secret": idpDatabase is required')
      useIdpClient('    idpDatabase: main')
      expectInvalid(run(['rotate', 'production', '--apply']), 'secret "web-client-secret": oidcClientId is required')
    })
  })

  describe('a valid rotation.yaml, as before', () => {
    it('record', () => {
      const { code, out } = run(['record', 'production', 'session-secret'])
      expect(code).toBe(0)
      expect(out).toContain('Recorded session-secret as rotated in production now.')
      expect(Object.keys(JSON.parse(readFileSync(state, 'utf-8')).lastRotated)).toEqual(['production/session-secret'])
    })

    it('rotate --apply', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes', '--skip-sync'])
      expect(code).toBe(0)
      expect(out).toMatch(/^\+ main\/production\s+ok/m)
      expect(out).toMatch(/^\+ session-secret\/production\s+ok/m)
    })

    it('schedule install goes on to look for op', () => {
      const { code, out } = run(['schedule', 'install', 'production'], { path: '' })
      expect(code).toBe(1)
      expect(out).not.toMatch(/config validation failed/i)
      // It stops at the first thing it needs: launchd, or op on the empty PATH.
      expect(out).toContain(process.platform === 'darwin' ? 'op is not on PATH' : 'macOS-only')
    })
  })
})
