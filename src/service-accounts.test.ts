import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stateFile } from './rotation-state.js'
import {
  describeExpiry, loadServiceAccounts, markRevokedCommand, markServiceAccountRevoked, recordServiceAccount,
  serviceAccountsFile, supersededAccountLines, supersededReminder, supersededServiceAccounts,
  type ServiceAccountRecord,
} from './service-accounts.js'
import type { CreatedServiceAccount } from './types.js'

const NOW = new Date('2026-12-04T14:35:44.000Z')

/** An account created `daysAgo` days before NOW that is valid for 90 days. */
const created = (accountName: string, daysAgo = 0, expiresIn = '90d'): CreatedServiceAccount => {
  const at = new Date(NOW.getTime() - daysAgo * 86_400_000)
  return {
    accountName,
    createdAt: at.toISOString(),
    expiresIn,
    expiresAt: expiresIn === '90d' ? new Date(at.getTime() + 90 * 86_400_000).toISOString() : null,
  }
}

const record = (accountName: string, daysAgo = 0, extra: Partial<ServiceAccountRecord> = {}): ServiceAccountRecord => (
  { env: 'production', secret: 'op-token', ...created(accountName, daysAgo), ...extra }
)

describe('the record of service accounts', () => {
  let home: string
  let repo: string
  const saved = { ...process.env }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'em-home-'))
    repo = mkdtempSync(join(tmpdir(), 'em-repo-'))
    process.env.EM_DATA_HOME = home
    delete process.env.EM_STATE_FILE
  })

  afterEach(() => {
    process.env = { ...saved }
    rmSync(home, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  })

  it('is service-accounts.json, beside the rotation history and outside the repository', () => {
    expect(serviceAccountsFile(repo)).toBe(join(dirname(stateFile(repo)), 'service-accounts.json'))
    expect(serviceAccountsFile(repo).startsWith(home)).toBe(true)
  })

  it('follows EM_STATE_FILE, so the scheduled job and a manual run share one file', () => {
    process.env.EM_STATE_FILE = join(home, 'pinned', 'rotation-state.json')
    expect(serviceAccountsFile(join(home, 'snapshot'))).toBe(join(home, 'pinned', 'service-accounts.json'))
    expect(serviceAccountsFile(repo)).toBe(join(home, 'pinned', 'service-accounts.json'))
  })

  it('is empty before anything is recorded, and no file is made by reading', () => {
    expect(loadServiceAccounts(repo)).toEqual([])
    expect(existsSync(serviceAccountsFile(repo))).toBe(false)
  })

  it('records each creation with name, creation time and expiry, in a file of mode 0600', () => {
    recordServiceAccount(repo, 'production', 'op-token', created('my-app-automation-20260905T143544Z', 90))
    recordServiceAccount(repo, 'production', 'op-token', created('my-app-automation-20261204T143544Z'))

    const file = serviceAccountsFile(repo)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({
      accounts: [
        {
          env: 'production',
          secret: 'op-token',
          accountName: 'my-app-automation-20260905T143544Z',
          createdAt: '2026-09-05T14:35:44.000Z',
          expiresIn: '90d',
          expiresAt: '2026-12-04T14:35:44.000Z',
        },
        {
          env: 'production',
          secret: 'op-token',
          accountName: 'my-app-automation-20261204T143544Z',
          createdAt: '2026-12-04T14:35:44.000Z',
          expiresIn: '90d',
          expiresAt: '2027-03-04T14:35:44.000Z',
        },
      ],
    })
    expect(loadServiceAccounts(repo).map((a) => a.accountName)).toEqual([
      'my-app-automation-20260905T143544Z', 'my-app-automation-20261204T143544Z',
    ])
    expect(existsSync(join(repo, '.environment-manager'))).toBe(false)
  })

  it('sets mode 0600 on a file that had another', () => {
    recordServiceAccount(repo, 'production', 'op-token', created('a-1', 1))
    chmodSync(serviceAccountsFile(repo), 0o644)
    recordServiceAccount(repo, 'production', 'op-token', created('a-2'))
    expect(statSync(serviceAccountsFile(repo)).mode & 0o777).toBe(0o600)
  })

  it('replaces the file in one step, and leaves no other file beside it', () => {
    recordServiceAccount(repo, 'production', 'op-token', created('a-1', 1))
    recordServiceAccount(repo, 'production', 'op-token', created('a-2'))
    markServiceAccountRevoked(repo, 'production', 'op-token', 'a-1', NOW)

    expect(readdirSync(dirname(serviceAccountsFile(repo)))).toEqual(['service-accounts.json'])
  })

  // root writes where the mode says it may not.
  it.skipIf(process.getuid?.() === 0)('leaves the record as it was, and no draft, when the new one cannot be put in its place', () => {
    recordServiceAccount(repo, 'production', 'op-token', created('a-1', 1))
    const file = serviceAccountsFile(repo)
    const before = readFileSync(file, 'utf-8')
    // The directory takes no new file, so the draft cannot be written; the record itself can still be read.
    chmodSync(dirname(file), 0o500)
    try {
      expect(() => recordServiceAccount(repo, 'production', 'op-token', created('a-2'))).toThrow()
      expect(readFileSync(file, 'utf-8')).toBe(before)
      expect(readdirSync(dirname(file))).toEqual(['service-accounts.json'])
    } finally {
      chmodSync(dirname(file), 0o700)
    }
  })

  it('writes only the six keys: a token handed in by mistake does not reach the file', () => {
    const withToken = { ...created('my-app-automation-20261204T143544Z'), token: 'ops_secret_token' } as CreatedServiceAccount
    recordServiceAccount(repo, 'production', 'op-token', withToken)

    const text = readFileSync(serviceAccountsFile(repo), 'utf-8')
    expect(text).not.toContain('ops_secret_token')
    expect(Object.keys(JSON.parse(text).accounts[0])).toEqual(['env', 'secret', 'accountName', 'createdAt', 'expiresIn', 'expiresAt'])
  })

  it('keeps an expiresIn it cannot parse as written, with no expiry', () => {
    recordServiceAccount(repo, 'production', 'op-token', created('my-app-automation-20261204T143544Z', 0, '3 months'))
    expect(loadServiceAccounts(repo)[0]).toMatchObject({ expiresIn: '3 months', expiresAt: null })
  })

  it.each([
    ['not JSON', '{ "accounts": ['],
    ['another shape', '{ "lastRotated": {} }'],
    ['an entry without a name', '{ "accounts": [{ "env": "production", "secret": "op-token" }] }'],
  ])('refuses a file that is %s, and leaves it as it is', (_what, content) => {
    mkdirSync(dirname(serviceAccountsFile(repo)), { recursive: true })
    writeFileSync(serviceAccountsFile(repo), content)

    expect(() => loadServiceAccounts(repo)).toThrow(serviceAccountsFile(repo))
    expect(() => recordServiceAccount(repo, 'production', 'op-token', created('a-1'))).toThrow(serviceAccountsFile(repo))
    expect(() => markServiceAccountRevoked(repo, 'production', 'op-token', 'a-1')).toThrow(serviceAccountsFile(repo))
    expect(readFileSync(serviceAccountsFile(repo), 'utf-8')).toBe(content)
  })

  describe('mark-revoked', () => {
    beforeEach(() => {
      recordServiceAccount(repo, 'production', 'op-token', created('a-1', 60))
      recordServiceAccount(repo, 'production', 'op-token', created('a-2', 30))
      recordServiceAccount(repo, 'production', 'op-token', created('a-3'))
      recordServiceAccount(repo, 'preview', 'op-token', created('a-1', 60))
    })

    it('takes one account off the list and leaves the others on it', () => {
      expect(supersededServiceAccounts(loadServiceAccounts(repo), NOW, 'production').map((a) => a.accountName)).toEqual(['a-1', 'a-2'])

      const result = markServiceAccountRevoked(repo, 'production', 'op-token', 'a-1', NOW)

      expect(result).toEqual({ status: 'marked', revokedAt: '2026-12-04T14:35:44.000Z', known: ['a-1', 'a-2', 'a-3'] })
      const accounts = loadServiceAccounts(repo)
      expect(supersededServiceAccounts(accounts, NOW, 'production').map((a) => a.accountName)).toEqual(['a-2'])
      // The record keeps the account, with the time it was marked; the one of the same name in preview is not touched.
      expect(accounts.map((a) => [a.env, a.accountName, a.revokedAt])).toEqual([
        ['production', 'a-1', '2026-12-04T14:35:44.000Z'],
        ['production', 'a-2', undefined],
        ['production', 'a-3', undefined],
        ['preview', 'a-1', undefined],
      ])
      expect(statSync(serviceAccountsFile(repo)).mode & 0o777).toBe(0o600)
    })

    it('says so when the account was marked before, and keeps the first time', () => {
      markServiceAccountRevoked(repo, 'production', 'op-token', 'a-1', NOW)
      const again = markServiceAccountRevoked(repo, 'production', 'op-token', 'a-1', new Date(NOW.getTime() + 5000))

      expect(again).toEqual({ status: 'already-marked', revokedAt: '2026-12-04T14:35:44.000Z', known: ['a-1', 'a-2', 'a-3'] })
      expect(loadServiceAccounts(repo)[0].revokedAt).toBe('2026-12-04T14:35:44.000Z')
    })

    it.each([
      ['a name that is not on record', 'production', 'op-token', 'a-9', ['a-1', 'a-2', 'a-3']],
      ['another secret', 'production', 'other-token', 'a-1', []],
      ['another environment', 'staging', 'op-token', 'a-1', []],
    ])('changes nothing for %s, and lists what is on record there', (_what, env, secret, name, known) => {
      const before = readFileSync(serviceAccountsFile(repo), 'utf-8')

      expect(markServiceAccountRevoked(repo, env, secret, name, NOW)).toEqual({ status: 'not-found', known })
      expect(readFileSync(serviceAccountsFile(repo), 'utf-8')).toBe(before)
    })
  })
})

describe('supersededServiceAccounts', () => {
  it('lists every account of a secret but the newest, which is the one in use', () => {
    const accounts = [record('a-1', 60), record('a-2', 30), record('a-3')]
    expect(supersededServiceAccounts(accounts, NOW).map((a) => a.accountName)).toEqual(['a-1', 'a-2'])
  })

  it('lists nothing after the first recorded rotation: there is no earlier record', () => {
    expect(supersededServiceAccounts([record('a-1')], NOW)).toEqual([])
    expect(supersededServiceAccounts([], NOW)).toEqual([])
  })

  it('keeps an account listed until it expires', () => {
    // 90 days and one second ago: expired one second before NOW.
    const old = record('a-1', 0, { createdAt: '2026-09-05T14:35:43.000Z', expiresAt: '2026-12-04T14:35:43.000Z' })
    const accounts = [old, record('a-2')]

    expect(supersededServiceAccounts(accounts, new Date('2026-12-04T14:35:42.000Z')).map((a) => a.accountName)).toEqual(['a-1'])
    expect(supersededServiceAccounts(accounts, NOW)).toEqual([])
  })

  it('keeps an account listed until it is marked as revoked', () => {
    const accounts = [record('a-1', 30), record('a-2')]
    expect(supersededServiceAccounts(accounts, NOW).map((a) => a.accountName)).toEqual(['a-1'])

    accounts[0].revokedAt = NOW.toISOString()
    expect(supersededServiceAccounts(accounts, NOW)).toEqual([])
  })

  it('keeps an account whose expiry is not known listed, however old, until it is marked as revoked', () => {
    const accounts = [record('a-1', 4000, { expiresIn: '3 months', expiresAt: null }), record('a-2')]
    expect(supersededServiceAccounts(accounts, NOW).map((a) => a.accountName)).toEqual(['a-1'])
  })

  it('counts each environment and each secret on its own', () => {
    const accounts = [
      record('a-1', 30),
      record('b-1', 30, { secret: 'op-token-ci' }),
      record('a-1', 30, { env: 'preview' }),
      record('a-2'),
      record('p-2', 0, { env: 'preview' }),
    ]

    // op-token-ci has one account, the one in use.
    expect(supersededServiceAccounts(accounts, NOW).map((a) => `${a.env}/${a.secret}/${a.accountName}`)).toEqual([
      'production/op-token/a-1', 'preview/op-token/a-1',
    ])
    expect(supersededServiceAccounts(accounts, NOW, 'preview').map((a) => a.accountName)).toEqual(['a-1'])
    expect(supersededServiceAccounts(accounts, NOW, 'staging')).toEqual([])
  })
})

describe('what is printed about superseded accounts', () => {
  it('shows the day an account expires, or an expiresIn it cannot parse as written', () => {
    expect(describeExpiry(record('a-1'))).toBe('expires 2027-03-04')
    expect(describeExpiry(record('a-1', 0, { expiresIn: '3 months', expiresAt: null }))).toBe('created 2026-12-04, expiresIn: 3 months')
  })

  it('quotes a name a shell would split in the mark-revoked command', () => {
    expect(markRevokedCommand('production', 'op-token', 'my-app-automation-20261204T143544Z'))
      .toBe('environment-manager mark-revoked production op-token my-app-automation-20261204T143544Z')
    expect(markRevokedCommand('production', 'op-token', 'My App-20261204T143544Z'))
      .toBe("environment-manager mark-revoked production op-token 'My App-20261204T143544Z'")
  })

  it('lists the superseded accounts with their secret and expiry, and how to take one off the list', () => {
    const lines = supersededAccountLines([
      record('my-app-automation-20261104T143544Z', 30),
      record('my-app-ci-20261104T143544Z', 30, { secret: 'op-token-ci', expiresIn: '3 months', expiresAt: null }),
    ], 'production')

    expect(lines).toEqual([
      'Superseded 1Password service accounts, still valid:',
      '  ! my-app-automation-20261104T143544Z (op-token): expires 2027-02-02',
      '  ! my-app-ci-20261104T143544Z (op-token-ci): created 2026-11-04, expiresIn: 3 months',
      '  Revoke each on 1Password.com, then run `environment-manager mark-revoked production <secret> <account-name>` to take it off this list.',
    ])
  })

  it('prints nothing when no account is superseded', () => {
    expect(supersededAccountLines([], 'production')).toEqual([])
  })

  describe('after a rotation', () => {
    const fresh = created('my-app-automation-20261204T143544Z')
    const remind = (earlier: ServiceAccountRecord[]) => supersededReminder('production', 'op-token', 'my-app-automation', fresh, earlier, NOW)

    it('names the account the new one replaces, its expiry, and that it must be revoked on 1Password.com', () => {
      const reminder = remind([record('my-app-automation-20261004T143544Z', 61), record('my-app-automation-20261104T143544Z', 30)])

      expect(reminder.lines).toEqual([
        '1Password service account of op-token: created my-app-automation-20261204T143544Z (expires 2027-03-04).',
        '  ! It replaces my-app-automation-20261104T143544Z, which still works: expires 2027-02-02.',
        '    Revoke it on 1Password.com, then run `environment-manager mark-revoked production op-token my-app-automation-20261104T143544Z`.',
      ])
      expect(reminder.notification).toBe('Revoke the old 1Password service account my-app-automation-20261104T143544Z on 1Password.com.')
      expect(reminder.named).toBe('my-app-automation-20261104T143544Z')
    })

    it('with no earlier record, names the configured accountName', () => {
      const reminder = remind([])

      expect(reminder.lines).toEqual([
        '1Password service account of op-token: created my-app-automation-20261204T143544Z (expires 2027-03-04).',
        '  ! No earlier account of op-token is on record for production. If there is one, its name is or begins with "my-app-automation",',
        '    and it still works until it expires: revoke it on 1Password.com.',
      ])
      expect(reminder.notification).toBe('Revoke the old 1Password service account, named my-app-automation, on 1Password.com.')
      expect(reminder.named).toBeUndefined()
    })

    it('shows an expiresIn it cannot parse as written, for the new account and for the old one', () => {
      const reminder = supersededReminder(
        'production', 'op-token', 'my-app-automation',
        created('my-app-automation-20261204T143544Z', 0, '3 months'),
        [record('my-app-automation-20261104T143544Z', 30, { expiresIn: '1 quarter', expiresAt: null })],
        NOW,
      )

      expect(reminder.lines[0]).toBe('1Password service account of op-token: created my-app-automation-20261204T143544Z (created 2026-12-04, expiresIn: 3 months).')
      expect(reminder.lines[1]).toBe('  ! It replaces my-app-automation-20261104T143544Z, which still works: created 2026-11-04, expiresIn: 1 quarter.')
    })

    it('asks for nothing when the replaced account has expired or is marked as revoked', () => {
      const expired = remind([record('my-app-automation-20260804T143544Z', 122)])
      expect(expired.lines[1]).toBe('  = It replaces my-app-automation-20260804T143544Z, which expired on 2026-11-02.')
      expect(expired.lines).toHaveLength(2)
      expect(expired.notification).toBeUndefined()
      expect(expired.named).toBeUndefined()

      const revoked = remind([record('my-app-automation-20261104T143544Z', 30, { revokedAt: '2026-12-01T09:00:00.000Z' })])
      expect(revoked.lines[1]).toBe('  = It replaces my-app-automation-20261104T143544Z, which is marked as revoked.')
      expect(revoked.lines).toHaveLength(2)
      expect(revoked.notification).toBeUndefined()
    })
  })
})
