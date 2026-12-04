import { describe, it, expect } from 'vitest'
import { getGitHubTargets } from './github-targets.js'
import type { SecretRotationConfig } from './types.js'

type Account = NonNullable<SecretRotationConfig['opServiceAccount']>

const ACCOUNT = { accountName: 'my-app-automation', vault: 'My Vault', permissions: 'read_items', expiresIn: '90d' }
const PAIR = { githubRepo: 'my-org/my-app', githubSecretName: 'OP_SERVICE_ACCOUNT_TOKEN' }

const entry = (opServiceAccount: Partial<Account> | undefined, overrides: Partial<SecretRotationConfig> = {}): SecretRotationConfig => ({
  name: 'op-token',
  type: 'op-service-account',
  onePassword: { itemId: 'Service account', field: 'credential' },
  environments: ['production'],
  ...(opServiceAccount ? { opServiceAccount: opServiceAccount as Account } : {}),
  ...overrides,
})

describe('getGitHubTargets: the target an op-service-account entry brings with it', () => {
  it('is a repository secret when the block names githubRepo and githubSecretName only, as before', () => {
    expect(getGitHubTargets(entry({ ...ACCOUNT, ...PAIR, settingsLocalPath: '.claude/settings.local.json' }))).toEqual([
      { owner: 'my-org', repo: 'my-app', secretName: 'OP_SERVICE_ACCOUNT_TOKEN' },
    ])
  })

  it('carries githubEnvironment, so nothing is aimed at the repository itself', () => {
    expect(getGitHubTargets(entry({ ...ACCOUNT, ...PAIR, githubEnvironment: 'production-deploy' }))).toEqual([
      { owner: 'my-org', repo: 'my-app', secretName: 'OP_SERVICE_ACCOUNT_TOKEN', githubEnvironment: 'production-deploy' },
    ])
  })

  it('is not added without the pair', () => {
    expect(getGitHubTargets(entry(ACCOUNT))).toEqual([])
    expect(getGitHubTargets(entry({ ...ACCOUNT, settingsLocalPath: '.claude/settings.local.json' }))).toEqual([])
  })

  it('is not added, and nothing throws, for half a pair that validation would have refused', () => {
    expect(getGitHubTargets(entry({ ...ACCOUNT, githubRepo: 'my-org/my-app' }))).toEqual([])
    expect(getGitHubTargets(entry({ ...ACCOUNT, githubSecretName: 'OP_SERVICE_ACCOUNT_TOKEN' }))).toEqual([])
    expect(getGitHubTargets(entry({ ...ACCOUNT, githubEnvironment: 'production-deploy' }))).toEqual([])
  })

  it('never turns an environment that validation would have refused into a repository secret', () => {
    // An empty name stays on the target: the GitHub adapter refuses it before it sends anything.
    expect(getGitHubTargets(entry({ ...ACCOUNT, ...PAIR, githubEnvironment: '' }))).toEqual([
      { owner: 'my-org', repo: 'my-app', secretName: 'OP_SERVICE_ACCOUNT_TOKEN', githubEnvironment: '' },
    ])
  })

  it('follows the `github` targets, which are used alone when the pair is left out', () => {
    const github = [{ owner: 'my-org', repo: 'my-app', secretName: 'OP_TOKEN', githubEnvironment: 'production-deploy' }]
    expect(getGitHubTargets(entry(ACCOUNT, { github }))).toEqual(github)
    expect(getGitHubTargets(entry({ ...ACCOUNT, ...PAIR }, { github }))).toEqual([
      ...github,
      { owner: 'my-org', repo: 'my-app', secretName: 'OP_SERVICE_ACCOUNT_TOKEN' },
    ])
  })

  it('is not added for an entry without the block, or of another type', () => {
    expect(getGitHubTargets(entry(undefined))).toEqual([])
    expect(getGitHubTargets(entry({ ...ACCOUNT, ...PAIR }, { type: 'external' }))).toEqual([])
  })
})
