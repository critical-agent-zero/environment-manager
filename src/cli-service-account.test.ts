import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { computeFingerprint } from './fingerprint.js'

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js')

// The token the `op` stand-in creates, and reads back from the item.
const TOKEN = 'ops_token_from_op'

const SETTINGS = '      settingsLocalPath: .claude/settings.local.json'
const PAIR = `      githubRepo: my-org/my-app
      githubSecretName: OP_SERVICE_ACCOUNT_TOKEN`
const ENVIRONMENT = '      githubEnvironment: production-deploy'

/** rotation.yaml with one op-service-account entry. `keys` are added to its block, `entryKeys` to the entry. */
const config = (keys: string[], entryKeys = ''): string => `secrets:
  - name: op-token
    type: op-service-account
    rotationIntervalDays: 60
    opServiceAccount:
      accountName: my-app-automation
      vault: My Vault
      permissions: read_items
      expiresIn: 90d
${keys.join('\n')}
    onePassword: { itemId: "Service account", field: "credential" }
${entryKeys}    environments: [production]
`

// Stand-ins that record what the CLI reaches for. `op`, `gh` and `osascript`
// are scripts in the only PATH directory. `op` answers with the token when an
// account is created and when the item is read.
const TOOL_STUB = (tool: string) => `#!/bin/sh
printf '${tool} %s\\n' "$*" >> "$EM_TEST_CALLS"
case "${tool} $*" in
  "op service-account create "*) echo ${TOKEN} ;;
  "op item get "*) echo ${TOKEN} ;;
esac
`

// fetch is replaced before the CLI loads and answers as the GitHub API would:
// the environment exists, a secret can be written, and a fingerprint variable
// is there only when EM_TEST_FINGERPRINT gives one. Nothing here can reach a
// real service.
const FETCH_STUB = `
import { appendFileSync } from 'node:fs'
globalThis.fetch = async (url, init = {}) => {
  const method = init.method ?? 'GET'
  const path = new URL(url).pathname
  appendFileSync(process.env.EM_TEST_CALLS, \`fetch \${method} \${path}\\n\`)
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status })
  if (path.endsWith('/secrets/public-key')) return json({ key: Buffer.alloc(32, 7).toString('base64'), key_id: 'key-1' })
  if (path.includes('/variables')) {
    if (method === 'POST') return json({}, 201)
    const fingerprint = process.env.EM_TEST_FINGERPRINT
    return method === 'GET' && fingerprint ? json({ value: fingerprint }) : json({ message: 'Not Found' }, 404)
  }
  if (path.includes('/secrets/')) return json({}, 201)
  return json({})
}
`

const ENVIRONMENT_PATH = '/repos/my-org/my-app/environments/production-deploy'
const REPOSITORY_PATH = '/repos/my-org/my-app/actions'

describe('an op-service-account entry chooses where its token goes', () => {
  let repo: string
  let calls: string
  let state: string
  let settings: string

  /** Runs the CLI with `extra` added to an environment that has a GitHub token and no 1Password one. */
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

  /**
   * What `schedule install` leaves for its job: the SHA-256 of rotation.yaml in approved.json, one level above
   * the directory the job runs in. A run with EM_SCHEDULED set rotates nothing without it.
   */
  function approveSnapshot(): void {
    const sha256 = createHash('sha256').update(readFileSync(join(repo, '.environment-manager', 'rotation.yaml'))).digest('hex')
    writeFileSync(join(dirname(repo), 'approved.json'), JSON.stringify({ sha256, approvedAt: new Date().toISOString() }))
  }

  /** Every call to op, gh, osascript or the network, in order. */
  function recordedCalls(): string[] {
    return existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n') : []
  }

  /** `<METHOD> <path>` of every GitHub request, in order. */
  const requests = (): string[] => recordedCalls().filter((c) => c.startsWith('fetch ')).map((c) => c.slice('fetch '.length))
  /** The requests that write: everything but a GET. */
  const writes = (): string[] => requests().filter((r) => !r.startsWith('GET '))
  const opCalls = (): string[] => recordedCalls().filter((c) => c.startsWith('op '))
  const settingsToken = (): unknown => JSON.parse(readFileSync(settings, 'utf-8')).env.OP_SERVICE_ACCOUNT_TOKEN

  beforeEach(() => {
    // One level down, so that approved.json has a directory of its own to be in.
    repo = join(mkdtempSync(join(tmpdir(), 'em-service-account-')), 'config')
    mkdirSync(repo)
    calls = join(repo, 'calls.log')
    state = join(repo, 'state.json')
    settings = join(repo, '.claude', 'settings.local.json')
    mkdirSync(join(repo, '.environment-manager'))
    writeFileSync(join(repo, 'fetch-stub.mjs'), FETCH_STUB)
    mkdirSync(join(repo, 'bin'))
    for (const tool of ['op', 'gh', 'osascript']) {
      writeFileSync(join(repo, 'bin', tool), TOOL_STUB(tool))
      chmodSync(join(repo, 'bin', tool), 0o755)
    }
  })

  afterEach(() => rmSync(dirname(repo), { recursive: true, force: true }))

  describe('with githubEnvironment', () => {
    beforeEach(() => useConfig(config([SETTINGS, PAIR, ENVIRONMENT])))

    /** Every request went to the environment, and none to the repository's own secrets or variables. */
    function expectEnvironmentOnly(): void {
      expect(requests().length).toBeGreaterThan(0)
      for (const request of requests()) expect(request.split(' ')[1].startsWith(ENVIRONMENT_PATH)).toBe(true)
      expect(requests().filter((r) => r.includes('/actions'))).toEqual([])
    }

    it('sync --apply writes the token and its fingerprint to that environment, and nothing at repository level', () => {
      const { code, out } = run(['sync', 'production', '--apply'])

      expect(code).toBe(0)
      expect(out).toContain('+ OP_SERVICE_ACCOUNT_TOKEN (my-org/my-app [production-deploy]): updated')
      expect(writes()).toEqual([
        `PUT ${ENVIRONMENT_PATH}/secrets/OP_SERVICE_ACCOUNT_TOKEN`,
        `PATCH ${ENVIRONMENT_PATH}/variables/OP_SERVICE_ACCOUNT_TOKEN__FINGERPRINT`,
        `POST ${ENVIRONMENT_PATH}/variables`,
      ])
      expectEnvironmentOnly()
      // The settings file is a destination of its own: it is still written.
      expect(settingsToken()).toBe(TOKEN)
    })

    it('sync, in a preview, reads the fingerprint from that environment and writes nothing', () => {
      const { code, out } = run(['sync', 'production'])

      expect(code).toBe(0)
      expect(out).toContain('GitHub Secrets (my-org/my-app [production-deploy]):')
      expect(writes()).toEqual([])
      expectEnvironmentOnly()
      expect(existsSync(settings)).toBe(false)
    })

    it('verify reads the fingerprint from that environment', () => {
      const { code, out } = run(['verify', 'production'], { EM_TEST_FINGERPRINT: computeFingerprint(TOKEN) })

      expect(code).toBe(0)
      expect(out).toContain('GitHub Secrets (my-org/my-app [production-deploy]):')
      expect(out).toContain('OP_SERVICE_ACCOUNT_TOKEN: OK')
      expect(requests()).toEqual([
        `GET ${ENVIRONMENT_PATH}`,
        `GET ${ENVIRONMENT_PATH}/variables/OP_SERVICE_ACCOUNT_TOKEN__FINGERPRINT`,
      ])
    })

    it('rotate --apply creates the account and pushes its token to that environment only', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes'])

      expect(code).toBe(0)
      expect(out).toMatch(/^\+ op-token\/production\s+ok/m)
      // The account is created under accountName and the UTC date and time of the rotation.
      expect(opCalls()[0]).toMatch(/^op service-account create my-app-automation-\d{8}T\d{6}Z --expires-in=90d --vault=My Vault:read_items --raw$/)
      expect(opCalls()[1]).toBe(`op item edit Service account credential[concealed]=${TOKEN}`)
      expect(out).toContain('+ OP_SERVICE_ACCOUNT_TOKEN (my-org/my-app [production-deploy]): updated')
      expect(writes()[0]).toBe(`PUT ${ENVIRONMENT_PATH}/secrets/OP_SERVICE_ACCOUNT_TOKEN`)
      expectEnvironmentOnly()
      expect(settingsToken()).toBe(TOKEN)
    })
  })

  describe('without githubRepo, githubSecretName and settingsLocalPath', () => {
    beforeEach(() => useConfig(config([])))

    /** No settings file was written, and none is named in what the command printed. */
    function expectNoSettingsFile(out: string): void {
      expect(existsSync(join(repo, '.claude'))).toBe(false)
      expect(out).not.toMatch(/undefined|settings\.|TypeError/)
      expect(out).not.toMatch(/^\s+at /m)
    }

    it('sync --apply writes nothing to GitHub and no settings file, and does not read the token', () => {
      const { code, out } = run(['sync', 'production', '--apply'])

      expect(code).toBe(0)
      expect(recordedCalls()).toEqual([])
      expect(out).not.toContain('OP_SERVICE_ACCOUNT_TOKEN')
      expectNoSettingsFile(out)
    })

    it('sync, in a preview, and verify have no GitHub secret to look at', () => {
      const preview = run(['sync', 'production'])
      expect(preview.code).toBe(0)
      expectNoSettingsFile(preview.out)

      const verify = run(['verify', 'production'])
      expect(verify.code).toBe(0)
      expect(verify.out).toContain('No GitHub secrets configured for this environment.')
      expect(recordedCalls()).toEqual([])
    })

    it('rotate --apply creates the account and stores its token in 1Password only', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes'])

      expect(code).toBe(0)
      expect(out).toMatch(/^\+ op-token\/production\s+ok/m)
      expect(recordedCalls()).toEqual([
        expect.stringMatching(/^op service-account create my-app-automation-\d{8}T\d{6}Z --expires-in=90d --vault=My Vault:read_items --raw$/),
        `op item edit Service account credential[concealed]=${TOKEN}`,
      ])
      expectNoSettingsFile(out)
    })

    it('rotate --apply refuses the entry when it has no onePassword either, and creates no account', () => {
      useConfig(config([]).replace(/^    onePassword: .*\n/m, ''))
      const { code, out } = run(['rotate', 'production', '--apply', '--yes'])

      expect(code).toBe(1)
      expect(out).toMatch(/^x op-token\/production\s+FAILED/m)
      expect(out).toContain('op-service-account has nowhere to keep the new token: give the entry `onePassword`, or `opServiceAccount.settingsLocalPath`')
      expect(recordedCalls()).toEqual([])
      expect(existsSync(state)).toBe(false)
      expectNoSettingsFile(out)
    })

    it('uses the `github` targets alone', () => {
      useConfig(config([], `    github:
      - { owner: my-org, repo: my-app, githubEnvironment: production-deploy, secretName: OP_TOKEN }
`))
      const { code, out } = run(['sync', 'production', '--apply'])

      expect(code).toBe(0)
      expect(out).toContain('+ OP_TOKEN (my-org/my-app [production-deploy]): updated')
      expect(writes()).toEqual([
        `PUT ${ENVIRONMENT_PATH}/secrets/OP_TOKEN`,
        `PATCH ${ENVIRONMENT_PATH}/variables/OP_TOKEN__FINGERPRINT`,
        `POST ${ENVIRONMENT_PATH}/variables`,
      ])
      expect(requests().filter((r) => r.includes('OP_SERVICE_ACCOUNT_TOKEN'))).toEqual([])
      expectNoSettingsFile(out)
    })

    it('with settingsLocalPath alone, sync --apply writes the settings file and nothing to GitHub', () => {
      useConfig(config([SETTINGS]))
      const { code, out } = run(['sync', 'production', '--apply'])

      expect(code).toBe(0)
      expect(out).toContain('~ .claude/settings.local.json: OP_SERVICE_ACCOUNT_TOKEN updated')
      expect(settingsToken()).toBe(TOKEN)
      expect(requests()).toEqual([])
    })

    it('with the GitHub pair alone, sync --apply writes the repository secret and no settings file', () => {
      useConfig(config([PAIR]))
      const { code, out } = run(['sync', 'production', '--apply'])

      expect(code).toBe(0)
      expect(writes()[0]).toBe(`PUT ${REPOSITORY_PATH}/secrets/OP_SERVICE_ACCOUNT_TOKEN`)
      expectNoSettingsFile(out)
    })
  })

  describe('with every key there was before, and no new one', () => {
    beforeEach(() => useConfig(config([SETTINGS, PAIR])))

    it('sync --apply writes the repository secret, its fingerprint variable and the settings file', () => {
      const { code, out } = run(['sync', 'production', '--apply'])

      expect(code).toBe(0)
      expect(out).toContain('+ OP_SERVICE_ACCOUNT_TOKEN (my-org/my-app): updated')
      expect(requests()).toEqual([
        `GET ${REPOSITORY_PATH}/variables/OP_SERVICE_ACCOUNT_TOKEN__FINGERPRINT`,
        `GET ${REPOSITORY_PATH}/secrets/public-key`,
        `PUT ${REPOSITORY_PATH}/secrets/OP_SERVICE_ACCOUNT_TOKEN`,
        `PATCH ${REPOSITORY_PATH}/variables/OP_SERVICE_ACCOUNT_TOKEN__FINGERPRINT`,
        `POST ${REPOSITORY_PATH}/variables`,
      ])
      expect(out).toContain('~ .claude/settings.local.json: OP_SERVICE_ACCOUNT_TOKEN updated')
      expect(settingsToken()).toBe(TOKEN)
      expect(statSync(settings).mode & 0o777).toBe(0o600)
    })

    it('verify reads the repository variable', () => {
      const { code, out } = run(['verify', 'production'], { EM_TEST_FINGERPRINT: computeFingerprint(TOKEN) })

      expect(code).toBe(0)
      expect(out).toContain('GitHub Secrets (my-org/my-app):')
      expect(requests()).toEqual([`GET ${REPOSITORY_PATH}/variables/OP_SERVICE_ACCOUNT_TOKEN__FINGERPRINT`])
    })

    it('rotate --apply writes the settings file and pushes the repository secret', () => {
      const { code, out } = run(['rotate', 'production', '--apply', '--yes'])

      expect(code).toBe(0)
      expect(out).toContain('[rotate] Updated .claude/settings.local.json')
      expect(settingsToken()).toBe(TOKEN)
      expect(writes()[0]).toBe(`PUT ${REPOSITORY_PATH}/secrets/OP_SERVICE_ACCOUNT_TOKEN`)
      expect(requests().filter((r) => r.includes('/environments/'))).toEqual([])
    })
  })

  describe('a block that validation refuses', () => {
    /** Refused with `message`, and nothing was created, contacted or written. */
    function expectInvalid(result: { code: number; out: string }, message: string): void {
      expect(result.out).toMatch(/config validation failed/i)
      expect(result.out).toContain(`  x ${message}`)
      expect(result.code).toBe(1)
      expect(result.out).not.toMatch(/^\s+at /m)
      // No account was created, no token read, no request sent, no file written.
      expect(existsSync(calls)).toBe(false)
      expect(existsSync(state)).toBe(false)
      expect(existsSync(join(repo, '.claude'))).toBe(false)
    }

    function expectInvalidEverywhere(message: string): void {
      expectInvalid(run(['sync', 'production']), message)
      expectInvalid(run(['sync', 'production', '--apply']), message)
      expectInvalid(run(['verify', 'production']), message)
      expectInvalid(run(['rotate', 'production']), message)
      expectInvalid(run(['rotate', 'production', '--apply']), message)
      expectInvalid(run(['rotate', 'production', '--due', '--apply']), message)
    }

    it('`environment` in place of githubEnvironment stops sync, verify and rotate', () => {
      useConfig(config([SETTINGS, PAIR, '      environment: production-deploy']))
      expectInvalidEverywhere('secret "op-token": opServiceAccount has `environment`; a GitHub environment is named with `githubEnvironment` (the secret\'s own `environments` list is something else)')
    })

    it('a block without the account keys stops sync and verify too, not only rotate', () => {
      useConfig(config([SETTINGS, PAIR]).replace(/^      (vault|expiresIn): .*\n/gm, ''))
      expectInvalidEverywhere('secret "op-token": opServiceAccount.vault is required')
      expect(run(['verify', 'production']).out).toContain('  x secret "op-token": opServiceAccount.expiresIn is required')
    })

    it('githubRepo without githubSecretName', () => {
      useConfig(config([SETTINGS, '      githubRepo: my-org/my-app']))
      expectInvalidEverywhere('secret "op-token": opServiceAccount has githubRepo but no githubSecretName; give both, or neither for no GitHub secret of its own')
    })

    it('githubEnvironment without the pair, an empty one, and an empty settingsLocalPath', () => {
      useConfig(config([ENVIRONMENT]))
      expectInvalidEverywhere('secret "op-token": opServiceAccount.githubEnvironment needs githubRepo and githubSecretName, the secret it puts in that environment')

      useConfig(config([PAIR, '      githubEnvironment: ""']))
      expectInvalidEverywhere('secret "op-token": opServiceAccount has an empty githubEnvironment')

      useConfig(config([PAIR, '      settingsLocalPath: ""']))
      expectInvalidEverywhere('secret "op-token": opServiceAccount.settingsLocalPath must be a non-empty string')
    })

    it('a githubRepo that is not owner/repo', () => {
      useConfig(config([PAIR.replace('my-org/my-app', 'my-app')]))
      expectInvalidEverywhere('secret "op-token": opServiceAccount.githubRepo "my-app" must be one owner and one repository, as `owner/repo`')
    })
  })

  // The notifier is only started on macOS.
  describe.runIf(process.platform === 'darwin')('the notification of a scheduled rotation', () => {
    const notification = (): string => recordedCalls().find((c) => c.startsWith('osascript ')) ?? ''
    const SCHEDULED = ['rotate', 'production', '--due', '--apply', '--notify', '--yes']

    it('asks for a sync in the repository when the entry has a settings file there', () => {
      useConfig(config([SETTINGS, PAIR, ENVIRONMENT]))
      approveSnapshot()
      const { code, out } = run(SCHEDULED, { EM_SCHEDULED: '1' })

      expect(code).toBe(0)
      expect(out).toContain('Scheduled run: left .claude/settings.local.json alone')
      expect(existsSync(settings)).toBe(false)
      expect(notification()).toContain('Rotated in production: op-token. Run `environment-manager sync production --apply` in the repository.')
    })

    it('does not when the entry has no settings file: the token is already in GitHub', () => {
      useConfig(config([PAIR, ENVIRONMENT]))
      approveSnapshot()
      const { code, out } = run(SCHEDULED, { EM_SCHEDULED: '1' })

      expect(code).toBe(0)
      expect(writes()[0]).toBe(`PUT ${ENVIRONMENT_PATH}/secrets/OP_SERVICE_ACCOUNT_TOKEN`)
      expect(notification()).toContain('Rotated in production: op-token')
      expect(notification()).not.toContain('sync')
      expect(out).not.toMatch(/undefined|settings\./)
    })
  })
})
