import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js')

const NEON_REF = 'op://My Vault/Neon/credential'
const GITHUB_REF = 'op://My Vault/GitHub/token'

// What the `op` and `gh` stand-ins answer. Each value is searched for in what
// the programs the CLI starts were given.
const NEON_FROM_OP = 'neon-key-from-1password'
const GITHUB_FROM_OP = 'github-token-from-1password'
const GITHUB_FROM_GH = 'github-token-from-gh-login'

const TOOL_ENV = `toolEnv:
  NEON_API_KEY: "${NEON_REF}"
  GITHUB_TOKEN: "${GITHUB_REF}"
`
const ENTRIES = `databases:
  - name: main
    neon: { projectId: "proj-main", productionBranchId: "br-main-prod", roleName: app_user }
    onePassword: { itemId: "main-item", field: "connection_string" }
secrets:
  - name: deploy-key
    type: external
    onePassword: { itemId: "deploy-item", field: "credential" }
    github:
      - { owner: my-org, repo: my-app, secretName: DEPLOY_KEY }
    environments: [production]
`

// Stand-ins for the programs the CLI starts. Each records its arguments and
// everything exported to it; `export -p` is a shell builtin, so the only PATH
// directory needs nothing else. `op read` answers for the two references, and
// `gh auth token` as a logged-in gh would.
const TOOL_STUB = (tool: string) => `#!/bin/sh
printf '${tool} %s\\n' "$*" >> "$EM_TEST_CALLS"
{ printf '== ${tool} %s\\n' "$*"; export -p; } >> "$EM_TEST_CHILD_ENV"
case "${tool} $*" in
  "op read ${NEON_REF}") echo ${NEON_FROM_OP} ;;
  "op read ${GITHUB_REF}") echo ${GITHUB_FROM_OP} ;;
  "op item get "*) echo deploy-key-value ;;
  "gh auth token") echo ${GITHUB_FROM_GH} ;;
esac
`

// fetch is replaced before the CLI loads. It records the credential each
// request carries, answers as the Neon API would, and tells GitHub requests
// that there is no fingerprint variable. Nothing here can reach a real service.
const FETCH_STUB = `
import { appendFileSync } from 'node:fs'
globalThis.fetch = async (url, init = {}) => {
  const authorization = new Headers(init.headers).get('authorization')
  appendFileSync(process.env.EM_TEST_CALLS, \`fetch \${init.method ?? 'GET'} \${new URL(url).host} \${authorization}\\n\`)
  if (String(url).startsWith('https://api.github.com/')) return new Response('{}', { status: 404 })
  const body = String(url).includes('/reset_password')
    ? { role: { password: 'new-password' } }
    : { uri: 'postgres://app_user:new-password@db.example.test/neondb' }
  return new Response(JSON.stringify(body), { status: 200 })
}
`

describe('toolEnv: the credentials the tool itself needs', () => {
  let repo: string
  let calls: string
  let childEnv: string
  let state: string

  /** Runs the CLI with `extra` added to an environment that has neither credential. */
  function run(args: string[], extra: Record<string, string> = {}): { code: number; out: string } {
    const env: Record<string, string> = {
      PATH: join(repo, 'bin'),
      // Whatever a command would keep in the home directory stays in the temporary one.
      HOME: repo,
      EM_STATE_FILE: state,
      EM_DATA_HOME: join(repo, 'data'),
      EM_TEST_CALLS: calls,
      EM_TEST_CHILD_ENV: childEnv,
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

  /** The credential each request to `host` carried. */
  function authorizations(host: string): string[] {
    return [...new Set(recordedCalls().filter((c) => c.startsWith('fetch ') && c.split(' ')[2] === host).map((c) => c.split(' ').slice(3).join(' ')))]
  }

  /** What was exported to the programs the CLI started, each under a `== <program> <arguments>` line. */
  function exportedToChildren(): string {
    return existsSync(childEnv) ? readFileSync(childEnv, 'utf-8') : ''
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'em-toolenv-'))
    calls = join(repo, 'calls.log')
    childEnv = join(repo, 'child-env.log')
    state = join(repo, 'state.json')
    mkdirSync(join(repo, '.environment-manager'))
    useConfig(TOOL_ENV + ENTRIES)
    writeFileSync(join(repo, 'fetch-stub.mjs'), FETCH_STUB)
    mkdirSync(join(repo, 'bin'))
    for (const tool of ['op', 'gh', 'osascript']) {
      writeFileSync(join(repo, 'bin', tool), TOOL_STUB(tool))
      chmodSync(join(repo, 'bin', tool), 0o755)
    }
  })

  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  describe('a name other than NEON_API_KEY or GITHUB_TOKEN', () => {
    const refusedName = (name: string) => `  x toolEnv "${name}": toolEnv accepts only NEON_API_KEY and GITHUB_TOKEN`

    function expectRefused(result: { code: number; out: string }, message: string): void {
      expect(result.out).toMatch(/config validation failed/i)
      expect(result.out).toContain(message)
      expect(result.code).toBe(1)
      expect(result.out).not.toMatch(/^\s+at /m)
      // Nothing was started or contacted: no op, no gh, no request.
      expect(existsSync(calls)).toBe(false)
      expect(existsSync(state)).toBe(false)
    }

    beforeEach(() => useConfig(`toolEnv:
  NEON_API_KEY: "${NEON_REF}"
  EM_STATE_FILE: "op://My Vault/Notes/path"
${ENTRIES}`))

    it('fails validation in sync, in a preview and with --apply', () => {
      expectRefused(run(['sync', 'production']), refusedName('EM_STATE_FILE'))
      expectRefused(run(['sync', 'production', '--apply']), refusedName('EM_STATE_FILE'))
    })

    it('fails validation in rotate, in a preview, with --apply and with --due', () => {
      expectRefused(run(['rotate', 'production']), refusedName('EM_STATE_FILE'))
      expectRefused(run(['rotate', 'production', '--apply']), refusedName('EM_STATE_FILE'))
      expectRefused(run(['rotate', 'production', '--due', '--apply']), refusedName('EM_STATE_FILE'))
    })

    it('fails validation in verify', () => {
      expectRefused(run(['verify', 'production']), refusedName('EM_STATE_FILE'))
    })

    it('fails validation in record, schedule install and schedule status', () => {
      expectRefused(run(['record', 'production', 'main']), refusedName('EM_STATE_FILE'))
      // No op or gh on PATH: an install that got past the config would stop there.
      expectRefused(run(['schedule', 'install', 'production'], { PATH: '' }), refusedName('EM_STATE_FILE'))
      expectRefused(run(['schedule', 'status', 'production'], { PATH: '' }), refusedName('EM_STATE_FILE'))
      // Nothing was copied or installed.
      expect(existsSync(join(repo, 'data'))).toBe(false)
      expect(existsSync(join(repo, 'Library'))).toBe(false)
    })

    it('fails validation even when the environment has both credentials, so no reference would be read', () => {
      expectRefused(run(['verify', 'production'], { NEON_API_KEY: 'x', GITHUB_TOKEN: 'x' }), refusedName('EM_STATE_FILE'))
    })

    it('OP_VAULT is pointed to the `vault` key', () => {
      useConfig(`toolEnv:
  OP_VAULT: "op://My Vault/Notes/vault"
${ENTRIES}`)
      expectRefused(run(['verify', 'production']), `${refusedName('OP_VAULT')}; name the 1Password vault with the \`vault\` key`)
    })
  })

  describe('GITHUB_TOKEN', () => {
    it('comes from toolEnv when the environment has none, and gh is not asked', () => {
      run(['verify', 'production'])
      expect(authorizations('api.github.com')).toEqual([`Bearer ${GITHUB_FROM_OP}`])
      expect(recordedCalls()).toContain(`op read ${GITHUB_REF}`)
      expect(recordedCalls().filter((c) => c.startsWith('gh '))).toEqual([])
    })

    it('from the environment wins over toolEnv, and its reference is not read', () => {
      run(['verify', 'production'], { GITHUB_TOKEN: 'github-token-from-env' })
      expect(authorizations('api.github.com')).toEqual(['Bearer github-token-from-env'])
      expect(recordedCalls()).not.toContain(`op read ${GITHUB_REF}`)
      expect(recordedCalls().filter((c) => c.startsWith('gh '))).toEqual([])
    })

    it('with none from either, the gh login is used', () => {
      useConfig(`toolEnv:
  NEON_API_KEY: "${NEON_REF}"
${ENTRIES}`)
      run(['verify', 'production'])
      expect(recordedCalls()).toContain('gh auth token')
      expect(authorizations('api.github.com')).toEqual([`Bearer ${GITHUB_FROM_GH}`])
    })

    it('with no toolEnv at all, the gh login is used', () => {
      useConfig(ENTRIES)
      run(['verify', 'production'])
      expect(recordedCalls().filter((c) => c.startsWith('op read'))).toEqual([])
      expect(recordedCalls()).toContain('gh auth token')
      expect(authorizations('api.github.com')).toEqual([`Bearer ${GITHUB_FROM_GH}`])
    })
  })

  describe('NEON_API_KEY', () => {
    const ROTATE_DATABASE = ['rotate', 'production', '--service', 'main', '--apply', '--yes', '--skip-sync']

    it('comes from toolEnv when the environment has none', () => {
      const { code } = run(ROTATE_DATABASE)
      expect(code).toBe(0)
      expect(authorizations('console.neon.tech')).toEqual([`Bearer ${NEON_FROM_OP}`])
      expect(recordedCalls()).toContain(`op read ${NEON_REF}`)
    })

    it('from the environment wins over toolEnv, and its reference is not read', () => {
      const { code } = run(ROTATE_DATABASE, { NEON_API_KEY: 'neon-key-from-env' })
      expect(code).toBe(0)
      expect(authorizations('console.neon.tech')).toEqual(['Bearer neon-key-from-env'])
      expect(recordedCalls()).not.toContain(`op read ${NEON_REF}`)
    })

    it('with none from either, the command says where it can be set and starts nothing else', () => {
      useConfig(ENTRIES)
      const { code, out } = run(['rotate', 'production'], { GITHUB_TOKEN: 'x' })
      expect(code).toBe(1)
      expect(out).toContain('Error: NEON_API_KEY is required: set it in the environment, or give it an op:// reference under `toolEnv` in rotation.yaml')
      expect(recordedCalls()).toEqual([])
    })
  })

  describe('the programs a command starts', () => {
    /** The `== <program> <arguments>` lines of the record, in order. */
    const started = (): string[] => exportedToChildren().split('\n').filter((l) => l.startsWith('== ')).map((l) => l.slice(3))

    function expectNoToolEnvValue(): void {
      const exported = exportedToChildren()
      expect(exported).not.toContain(NEON_FROM_OP)
      expect(exported).not.toContain(GITHUB_FROM_OP)
      expect(exported).not.toContain('NEON_API_KEY')
      expect(exported).not.toContain('GITHUB_TOKEN')
      // The record is of the environment: it has what the CLI itself was started with.
      expect(exported).toContain('EM_TEST_CALLS')
    }

    it('rotate --apply: op and the notifier receive no toolEnv value', () => {
      const { code } = run(['rotate', 'production', '--service', 'main', '--apply', '--yes', '--notify'])
      expect(code).toBe(0)
      // Both references were read, then op ran again to store the new connection string.
      expect(started().slice(0, 2).sort()).toEqual([`op read ${GITHUB_REF}`, `op read ${NEON_REF}`].sort())
      expect(started().some((s) => s.startsWith('op item edit main-item '))).toBe(true)
      if (process.platform === 'darwin') expect(started().some((s) => s.startsWith('osascript '))).toBe(true)
      expect(authorizations('console.neon.tech')).toEqual([`Bearer ${NEON_FROM_OP}`])
      expectNoToolEnvValue()
    })

    it('verify: gh and the op calls that follow receive no toolEnv value', () => {
      useConfig(`toolEnv:
  NEON_API_KEY: "${NEON_REF}"
${ENTRIES}`)
      run(['verify', 'production'])
      expect(started()[0]).toBe(`op read ${NEON_REF}`)
      expect(started()).toContain('gh auth token')
      expect(started().some((s) => s.startsWith('op item get deploy-item '))).toBe(true)
      expectNoToolEnvValue()
    })

    it('sync --apply: the op calls that follow receive no toolEnv value', () => {
      run(['sync', 'production', '--apply'])
      expect(started().slice(0, 2).sort()).toEqual([`op read ${GITHUB_REF}`, `op read ${NEON_REF}`].sort())
      expect(started().some((s) => s.startsWith('op item get deploy-item '))).toBe(true)
      expect(authorizations('api.github.com')).toEqual([`Bearer ${GITHUB_FROM_OP}`])
      expectNoToolEnvValue()
    })

    it('still inherit a variable of the real environment, which toolEnv does not replace', () => {
      run(['verify', 'production'], { GITHUB_TOKEN: 'github-token-from-env' })
      const exported = exportedToChildren()
      expect(exported).toContain('github-token-from-env')
      expect(exported).not.toContain(NEON_FROM_OP)
      expect(exported).not.toContain(GITHUB_FROM_OP)
      expect(exported).not.toContain('NEON_API_KEY')
    })
  })
})
