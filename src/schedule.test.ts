import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  scheduleLabel, buildLaunchAgentPlist, scheduledCommand, snapshotConfig, configDrift, snapshotDrift, driftLines,
  readApprovedSnapshot, SnapshotNotApprovedError,
  installSchedule, scheduleStatus, uninstallSchedule, unsupportedPlatformMessage,
} from './schedule.js'

describe('scheduleLabel', () => {
  it('derives a launchd label from the repo directory and environment', () => {
    expect(scheduleLabel('/Users/me/code/My Repo', 'production'))
      .toBe('com.critical-labs.environment-manager.my-repo.production')
  })
})

describe('scheduledCommand', () => {
  it('runs the installed copy with node, rotating only what is due, and notifies', () => {
    expect(scheduledCommand('/opt/node/bin/node', '/data/runtime/cli.js', 'production')).toEqual([
      '/opt/node/bin/node', '/data/runtime/cli.js', 'rotate', 'production', '--due', '--apply', '--notify', '--yes',
    ])
  })

  it('passes --yes: the job has no terminal, and rotate --apply rotates nothing there without it', () => {
    expect(scheduledCommand('node', 'cli.js', 'preview').slice(2)).toEqual(['rotate', 'preview', '--due', '--apply', '--notify', '--yes'])
  })

  it('is what the LaunchAgent runs', () => {
    const plist = buildLaunchAgentPlist({
      label: 'com.critical-labs.environment-manager.repo.production',
      programArguments: scheduledCommand('/opt/node/bin/node', '/data/runtime/cli.js', 'production'),
      workingDirectory: '/data/config',
      environment: {},
      logPath: '/data/repo.production.log',
      hour: 10,
    })
    expect(plist).toMatch(/<string>--apply<\/string>\s*<string>--notify<\/string>\s*<string>--yes<\/string>\s*<\/array>/)
  })
})

describe('on a system without launchd', () => {
  it('the hint for cron or CI shows the command with --yes', () => {
    expect(unsupportedPlatformMessage()).toContain('`environment-manager rotate <env> --due --apply --yes`')
  })

  // On macOS these would act on the real LaunchAgents: only where they refuse.
  it.runIf(process.platform !== 'darwin')('install, uninstall and status refuse with that hint', async () => {
    await expect(installSchedule('/repo', 'production', Buffer.from('secrets: []\n'))).rejects.toThrow(unsupportedPlatformMessage())
    await expect(uninstallSchedule('/repo', 'production')).rejects.toThrow(unsupportedPlatformMessage())
    await expect(scheduleStatus('/repo', 'production')).rejects.toThrow(unsupportedPlatformMessage())
  })
})

describe('buildLaunchAgentPlist', () => {
  const plist = buildLaunchAgentPlist({
    label: 'com.critical-labs.environment-manager.repo.production',
    programArguments: ['/opt/node/bin/node', '/data/runtime/cli.js', 'rotate', 'production'],
    workingDirectory: '/data/config & co',
    environment: { PATH: '/opt/node/bin:/usr/bin:/bin', EM_STATE_FILE: '/data/rotation-state.json' },
    logPath: '/Users/me/Library/Logs/environment-manager/repo.production.log',
    hour: 10,
  })

  it('runs at login and once a day at the given hour', () => {
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>')
    expect(plist).toMatch(/<key>StartCalendarInterval<\/key>\s*<dict>\s*<key>Hour<\/key>\s*<integer>10<\/integer>\s*<key>Minute<\/key>\s*<integer>0<\/integer>/)
  })

  it('runs from the snapshot directory with the given environment', () => {
    expect(plist).toContain('<key>WorkingDirectory</key>\n  <string>/data/config &amp; co</string>')
    expect(plist).toContain('<key>PATH</key>\n    <string>/opt/node/bin:/usr/bin:/bin</string>')
    expect(plist).toContain('<key>EM_STATE_FILE</key>\n    <string>/data/rotation-state.json</string>')
  })

  it('lists every program argument and logs both streams to one file', () => {
    for (const arg of ['/opt/node/bin/node', '/data/runtime/cli.js', 'rotate', 'production']) {
      expect(plist).toContain(`<string>${arg}</string>`)
    }
    expect(plist.match(/repo\.production\.log/g)).toHaveLength(2)
  })

  it('is a well-formed property list', () => {
    expect(plist.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true)
    expect(plist.trimEnd().endsWith('</plist>')).toBe(true)
  })
})

describe('config snapshot', () => {
  let repo: string
  let data: string
  let source: string
  let copy: string
  let approval: string

  const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'em-repo-'))
    data = mkdtempSync(join(tmpdir(), 'em-data-'))
    source = join(repo, '.environment-manager', 'rotation.yaml')
    copy = join(data, 'config', '.environment-manager', 'rotation.yaml')
    approval = join(data, 'approved.json')
    mkdirSync(join(repo, '.environment-manager'))
    writeFileSync(source, 'secrets: []\n')
  })

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  })

  it('copies rotation.yaml, and only it, into the snapshot', () => {
    writeFileSync(join(repo, '.environment-manager', 'prod.manifest.yaml'), 'shared: {}\n')
    const dir = snapshotConfig(repo, data)
    expect(dir).toBe(join(data, 'config'))
    expect(readFileSync(join(dir, '.environment-manager', 'rotation.yaml'), 'utf-8')).toBe('secrets: []\n')
    expect(existsSync(join(dir, '.environment-manager', 'prod.manifest.yaml'))).toBe(false)
  })

  it('copies the file byte for byte, and records the SHA-256 of the copy and when it was approved', () => {
    // A byte order mark, CRLF line ends and a byte that is not UTF-8: none of it is rewritten.
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('secrets: []\r\n# caf'), Buffer.from([0xe9, 0x0a])])
    writeFileSync(source, bytes)
    const before = Date.now()
    snapshotConfig(repo, data)

    expect(readFileSync(copy).equals(bytes)).toBe(true)
    const approved = JSON.parse(readFileSync(approval, 'utf-8'))
    expect(Object.keys(approved)).toEqual(['sha256', 'approvedAt'])
    expect(approved.sha256).toBe(sha256(readFileSync(copy)))
    expect(Date.parse(approved.approvedAt)).toBeGreaterThanOrEqual(before)
  })

  it.skipIf(process.platform === 'win32')('keeps the copy and its approval to the user', () => {
    snapshotConfig(repo, data)
    expect(statSync(copy).mode & 0o077).toBe(0)
    expect(statSync(approval).mode & 0o077).toBe(0)
  })

  it('replaces an earlier snapshot and its approval', () => {
    snapshotConfig(repo, data)
    const first = JSON.parse(readFileSync(approval, 'utf-8')).sha256
    writeFileSync(join(data, 'config', 'left-behind'), '')
    writeFileSync(source, 'secrets: []\ndatabases: []\n')
    snapshotConfig(repo, data)

    expect(readFileSync(copy, 'utf-8')).toBe('secrets: []\ndatabases: []\n')
    expect(existsSync(join(data, 'config', 'left-behind'))).toBe(false)
    const second = JSON.parse(readFileSync(approval, 'utf-8')).sha256
    expect(second).not.toBe(first)
    expect(second).toBe(sha256(readFileSync(copy)))
  })

  it('leaves an earlier snapshot and its approval alone when the repository file cannot be read', () => {
    snapshotConfig(repo, data)
    const approved = readFileSync(approval, 'utf-8')
    // A directory where the file was: it is there, and reading it fails.
    rmSync(source)
    mkdirSync(source)

    expect(() => snapshotConfig(repo, data)).toThrow()
    expect(readFileSync(copy, 'utf-8')).toBe('secrets: []\n')
    expect(readFileSync(approval, 'utf-8')).toBe(approved)
    expect(snapshotDrift(data)).toBe(false)
  })

  describe('given the bytes of the file, as schedule install does with the ones it validated', () => {
    it('copies and approves those bytes, not a later state of the repository file', () => {
      const validated = readFileSync(source)
      // The file changes after it was validated, as it can while the release is installed.
      writeFileSync(source, 'secrets: [changed]\n')

      const dir = snapshotConfig(repo, data, validated)

      expect(readFileSync(copy).equals(validated)).toBe(true)
      expect(JSON.parse(readFileSync(approval, 'utf-8')).sha256).toBe(sha256(validated))
      // The job accepts the copy, and status reports that the repository has moved on.
      expect(readApprovedSnapshot(dir).equals(validated)).toBe(true)
      expect(snapshotDrift(data)).toBe(false)
      expect(configDrift(repo, data)).toBe(true)
    })

    it('does not read the repository file: it need not be there any more', () => {
      const validated = readFileSync(source)
      rmSync(repo, { recursive: true, force: true })

      snapshotConfig(repo, data, validated)

      expect(readFileSync(copy, 'utf-8')).toBe('secrets: []\n')
      expect(JSON.parse(readFileSync(approval, 'utf-8')).sha256).toBe(sha256(validated))
    })

    it('copies them byte for byte', () => {
      const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('secrets: []\r\n# caf'), Buffer.from([0xe9, 0x0a])])
      snapshotConfig(repo, data, bytes)
      expect(readFileSync(copy).equals(bytes)).toBe(true)
      expect(JSON.parse(readFileSync(approval, 'utf-8')).sha256).toBe(sha256(bytes))
    })
  })

  it('reports no drift until the repository config changes', () => {
    snapshotConfig(repo, data)
    expect(configDrift(repo, data)).toBe(false)
    writeFileSync(join(repo, '.environment-manager', 'rotation.yaml'), 'secrets: [changed]\n')
    expect(configDrift(repo, data)).toBe(true)
  })

  describe('what schedule status compares with approved.json', () => {
    beforeEach(() => {
      snapshotConfig(repo, data)
    })

    it('finds nothing changed right after install', () => {
      expect(configDrift(repo, data)).toBe(false)
      expect(snapshotDrift(data)).toBe(false)
    })

    it('a changed repository file is not a changed snapshot', () => {
      writeFileSync(source, 'secrets: [changed]\n')
      expect(configDrift(repo, data)).toBe(true)
      expect(snapshotDrift(data)).toBe(false)
    })

    it('a changed snapshot is not a changed repository file', () => {
      writeFileSync(copy, 'secrets: [changed]\n')
      expect(snapshotDrift(data)).toBe(true)
      expect(configDrift(repo, data)).toBe(false)
    })

    it('a snapshot changed to what the repository has now is still a changed snapshot', () => {
      writeFileSync(source, 'secrets: [changed]\n')
      writeFileSync(copy, 'secrets: [changed]\n')
      expect(snapshotDrift(data)).toBe(true)
      expect(configDrift(repo, data)).toBe(true)
    })

    it('a snapshot that is gone counts as changed', () => {
      rmSync(copy)
      expect(snapshotDrift(data)).toBe(true)
      expect(configDrift(repo, data)).toBe(false)
    })

    it.each([
      ['missing', undefined],
      ['not JSON', '{'],
      ['without a hash', '{}'],
    ])('with approved.json %s, neither can be told to match', (_what, content) => {
      rmSync(approval)
      if (content !== undefined) writeFileSync(approval, content)
      expect(snapshotDrift(data)).toBe(true)
      expect(configDrift(repo, data)).toBe(true)
    })

    it('reads the snapshot in the data directory, not the repository file', () => {
      rmSync(repo, { recursive: true, force: true })
      expect(snapshotDrift(data)).toBe(false)
      expect(configDrift(repo, data)).toBe(true)
    })
  })

  describe('the lines schedule status prints', () => {
    const COPY = "the schedule's copy of rotation.yaml is not the one install approved: it was changed after install, or approved.json cannot be read."
    const SNAPSHOT = `${COPY} A scheduled run refuses it and rotates nothing. Re-run install.`
    const SNAPSHOT_OTHER_RELEASE = `${COPY} This release refuses such a copy and rotates nothing; the pinned release may use it as it is. Re-run install.`
    const REPOSITORY = 'rotation.yaml has changed since install; the schedule still uses the old copy. Re-run install to approve it.'
    const REPOSITORY_TOO = 'rotation.yaml in the repository does not match what install approved either. Re-running install approves it as it is now.'

    /** For a job pinned to the release that is asked, 1.2.3. */
    const lines = (status: { configChanged: boolean; snapshotChanged: boolean; pinnedVersion?: string }): string[] =>
      driftLines({ pinnedVersion: '1.2.3', ...status }, '1.2.3')

    it('are none when both match the approval', () => {
      expect(lines({ configChanged: false, snapshotChanged: false })).toEqual([])
    })

    it('flag a changed repository file as before', () => {
      expect(lines({ configChanged: true, snapshotChanged: false })).toEqual([REPOSITORY])
    })

    it('flag a changed snapshot on a line of its own', () => {
      expect(lines({ configChanged: false, snapshotChanged: true })).toEqual([SNAPSHOT])
    })

    it('flag both when both changed, without saying that the schedule still uses its copy', () => {
      expect(lines({ configChanged: true, snapshotChanged: true })).toEqual([SNAPSHOT, REPOSITORY_TOO])
    })

    it.each([
      ['another release', '1.2.2'],
      ['a release that cannot be read from the LaunchAgent', undefined],
    ])('do not say that a job pinned to %s refuses a changed snapshot: it may not make the comparison', (_what, pinnedVersion) => {
      expect(lines({ configChanged: false, snapshotChanged: true, pinnedVersion })).toEqual([SNAPSHOT_OTHER_RELEASE])
      expect(lines({ configChanged: true, snapshotChanged: true, pinnedVersion })).toEqual([SNAPSHOT_OTHER_RELEASE, REPOSITORY_TOO])
    })

    it('say the same of the repository file whatever release is pinned', () => {
      expect(lines({ configChanged: true, snapshotChanged: false, pinnedVersion: '1.2.2' })).toEqual([REPOSITORY])
    })
  })

  describe('readApprovedSnapshot, for the scheduled job', () => {
    let snapshot: string

    beforeEach(() => {
      snapshot = snapshotConfig(repo, data)
    })

    /** The real files, with every path that is read kept in `seen`. */
    function recordingReader(seen: string[]): (path: string) => Buffer {
      return (path) => {
        seen.push(path)
        return readFileSync(path)
      }
    }

    it('returns the bytes of the copy when they are the approved ones', () => {
      expect(readApprovedSnapshot(snapshot).toString('utf-8')).toBe('secrets: []\n')
    })

    it('finds approved.json one level above the directory it is given', () => {
      const elsewhere = mkdtempSync(join(tmpdir(), 'em-data-'))
      try {
        const moved = snapshotConfig(repo, elsewhere)
        rmSync(approval)
        expect(readApprovedSnapshot(moved).toString('utf-8')).toBe('secrets: []\n')
        expect(() => readApprovedSnapshot(snapshot)).toThrow(SnapshotNotApprovedError)
      } finally {
        rmSync(elsewhere, { recursive: true, force: true })
      }
    })

    it('refuses a copy that was changed, naming the copy and approved.json', () => {
      writeFileSync(copy, 'secrets: [changed]\n')
      expect(() => readApprovedSnapshot(snapshot)).toThrow(SnapshotNotApprovedError)
      expect(() => readApprovedSnapshot(snapshot)).toThrow(
        `the schedule's copy of rotation.yaml has changed since \`schedule install\` approved it: ${copy} does not have the SHA-256 recorded in ${approval}`,
      )
    })

    it('refuses when approved.json is missing, and does not read the copy then', () => {
      rmSync(approval)
      const seen: string[] = []
      expect(() => readApprovedSnapshot(snapshot, recordingReader(seen))).toThrow(
        `cannot tell whether the schedule's copy of rotation.yaml is the one \`schedule install\` approved: ${approval} is missing, cannot be read or records no SHA-256`,
      )
      expect(seen).toEqual([approval])
    })

    it.each([
      ['not JSON', '{'],
      ['null', 'null'],
      ['without a hash', '{ "approvedAt": "2026-01-01T00:00:00.000Z" }'],
      ['with a hash that is not text', '{ "sha256": 1 }'],
      ['with a hash that is not a SHA-256', '{ "sha256": "abc" }'],
    ])('refuses an approved.json %s', (_what, content) => {
      writeFileSync(approval, content)
      expect(() => readApprovedSnapshot(snapshot)).toThrow(SnapshotNotApprovedError)
      expect(() => readApprovedSnapshot(snapshot)).toThrow('is missing, cannot be read or records no SHA-256')
    })

    it('refuses when the copy cannot be read', () => {
      rmSync(copy)
      expect(() => readApprovedSnapshot(snapshot)).toThrow(SnapshotNotApprovedError)
      expect(() => readApprovedSnapshot(snapshot)).toThrow(`cannot read the schedule's copy of rotation.yaml, ${copy}`)
    })

    it('accepts an approval written by an earlier release: the same two keys, with the hash of the file that was copied', () => {
      writeFileSync(approval, JSON.stringify({ sha256: sha256(readFileSync(source)), approvedAt: '2026-01-01T00:00:00.000Z' }, null, 2) + '\n')
      expect(readApprovedSnapshot(snapshot).toString('utf-8')).toBe('secrets: []\n')
    })

    it('reads the copy once', () => {
      const seen: string[] = []
      readApprovedSnapshot(snapshot, recordingReader(seen))
      expect(seen).toEqual([approval, copy])
    })

    it('returns the bytes it hashed, not a later state of the file', () => {
      // The file changes right after it is read: a second read would see other bytes.
      const reader = (path: string): Buffer => {
        const bytes = readFileSync(path)
        if (path === copy) writeFileSync(copy, 'secrets: [changed]\n')
        return bytes
      }
      expect(readApprovedSnapshot(snapshot, reader).toString('utf-8')).toBe('secrets: []\n')
      expect(readFileSync(copy, 'utf-8')).toBe('secrets: [changed]\n')
    })
  })
})
