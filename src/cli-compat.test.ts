import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { LegacyWidthHelp } from './commander-compat.js'

// Commander 13 to 15 changed how a command line is parsed and how help is
// wrapped. src/commander-compat.ts keeps what commander 11 did; these pin it,
// so that a later upgrade cannot change it without a test saying so.

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js')

interface Run { code: number | null; stdout: string; stderr: string }

describe('the command line parses as it did with commander 11', () => {
  let home: string

  // Nothing of this machine reaches the CLI: it runs in an empty temporary
  // directory that is also its home, with an empty PATH. Every command that
  // gets as far as its action stops there, at the missing config.
  const run = (...args: string[]): Run => {
    const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
      cwd: home,
      encoding: 'utf-8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
      env: { PATH: '', HOME: home, EM_DATA_HOME: join(home, 'data') },
    })
    if (result.error) throw result.error
    return { code: result.status, stdout: result.stdout, stderr: result.stderr.replaceAll(home, '<home>') }
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'em-compat-'))
  })

  afterEach(() => rmSync(home, { recursive: true, force: true }))

  describe('an unknown command', () => {
    it('prints the program help and exits 0', () => {
      const help = run('--help')
      expect(help.code).toBe(0)
      expect(help.stdout).toContain('Commands:')
      for (const args of [['bogus'], ['bogus', 'production'], ['rotat', 'production']]) {
        expect(run(...args), args.join(' ')).toEqual({ code: 0, stdout: help.stdout, stderr: '' })
      }
    })

    it('with an option the program does not have is an unknown option', () => {
      expect(run('rotat', 'production', '--apply')).toEqual({ code: 1, stdout: '', stderr: "error: unknown option '--apply'\n" })
    })

    it('under `schedule` is an error', () => {
      expect(run('schedule', 'bogus')).toMatchObject({ code: 1, stdout: '', stderr: "error: unknown command 'bogus'\n" })
    })
  })

  describe('help <command>', () => {
    it('prints the program help, not the command\'s, and exits 0', () => {
      const help = run('--help')
      for (const args of [['help'], ['help', 'sync'], ['help', 'schedule', 'install'], ['help', 'bogus']]) {
        expect(run(...args), args.join(' ')).toEqual({ code: 0, stdout: help.stdout, stderr: '' })
      }
    })

    it('under `schedule` prints that command\'s help', () => {
      const install = run('schedule', 'install', '--help')
      expect(install.stdout).toContain('Usage: environment-manager schedule install')
      expect(run('schedule', 'help', 'install')).toEqual({ code: 0, stdout: install.stdout, stderr: '' })
    })
  })

  describe('excess arguments', () => {
    it('are ignored, so the command runs as without them', () => {
      for (const args of [
        ['verify', 'production'],
        ['sync', 'production'],
        ['rotate', 'production', '--mode', 'db'],
        ['clear-previous', 'production', 'a-secret'],
        ['record', 'production', 'a-name'],
        ['mark-revoked', 'production', 'a-secret', 'an-account'],
        ['schedule', 'status', 'production'],
        ['render', 'production'],
      ]) {
        const expected = run(...args)
        expect(expected.code, args.join(' ')).toBe(1)
        expect(expected.stderr).not.toContain('too many arguments')
        expect(run(...args, 'extra'), `${args.join(' ')} extra`).toEqual(expected)
        expect(run(args[0], '--', ...args.slice(1), 'extra', 'more'), `${args[0]} -- ...`).toEqual(expected)
      }
    })
  })

  describe('a negative number', () => {
    it('is an unknown option, not a command-argument', () => {
      expect(run('record', '-1', 'a-name')).toEqual({ code: 1, stdout: '', stderr: "error: unknown option '-1'\n" })
      expect(run('record', 'production', '-5')).toEqual({ code: 1, stdout: '', stderr: "error: unknown option '-5'\n" })
      expect(run('render', '-1.5')).toEqual({ code: 1, stdout: '', stderr: "error: unknown option '-1.5'\n" })
      expect(run('schedule', 'status', '-0')).toEqual({ code: 1, stdout: '', stderr: "error: unknown option '-0'\n" })
    })

    it('after -- is a command-argument', () => {
      expect(run('render', '--', '-1').stderr).toContain('No .environment-manager/-1.manifest.yaml')
    })
  })

  describe('help', () => {
    it('wraps at 79 columns when not printed to a terminal', () => {
      const { stdout } = run('rotate', '--help')
      expect(stdout).toContain('  --skip-sync       Skip the automatic reconcile after rotation (default:\n                    false)\n')
      const { stdout: status } = run('schedule', 'status', '--help')
      expect(status).toContain('rotation.yaml or the schedule\'s copy of it changed since install, and recent\nlog lines\n')
    })

    it('wraps one column short of a terminal\'s width, and at 79 for a terminal of 0 columns', () => {
      // Commander 11 took a width of 0 for 80, so wrapped at 79; commander 15 wraps nothing at 0.
      const widthFor = (columns: number | undefined): number | undefined => {
        const help = new LegacyWidthHelp()
        help.prepareContext({ helpWidth: columns })
        return help.helpWidth
      }
      expect(widthFor(0)).toBe(79)
      expect(widthFor(undefined)).toBe(79)
      expect(widthFor(40)).toBe(39)
      expect(widthFor(120)).toBe(119)
    })

    it('is not shown for a missing argument: one error line on stderr', () => {
      expect(run('sync')).toEqual({ code: 1, stdout: '', stderr: "error: missing required argument 'env'\n" })
    })
  })
})
