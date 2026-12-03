import { describe, it, expect } from 'vitest'
import { formatGitHubReconcile, formatGitHubVerification } from './print-github.js'

describe('formatGitHubVerification', () => {
  it('prints repository secrets exactly as before', () => {
    expect(formatGitHubVerification([
      { secretName: 'DEPLOY_KEY', repo: 'my-org/my-app', status: 'ok' },
      { secretName: 'API_TOKEN', repo: 'my-org/my-app', status: 'unverified', githubFingerprint: null },
      { secretName: 'OLD_KEY', repo: 'my-org/my-app', status: 'mismatch', opFingerprint: 'fp:a', githubFingerprint: 'fp:b' },
    ])).toEqual([
      'GitHub Secrets (my-org/my-app):',
      '  DEPLOY_KEY: OK',
      '  API_TOKEN: UNVERIFIED (no fingerprint variable)',
      '  OLD_KEY: MISMATCH (op: fp:a github: fp:b)',
      '',
    ])
  })

  it('groups an environment\'s secrets under the repository and that environment, and prints a failed target\'s error', () => {
    expect(formatGitHubVerification([
      { secretName: 'STORAGE_KEY', repo: 'my-org/my-app', status: 'ok' },
      { secretName: 'STORAGE_KEY', repo: 'my-org/my-app', githubEnvironment: 'production-deploy', status: 'ok' },
      { secretName: 'STORAGE_KEY', repo: 'my-org/my-app', githubEnvironment: 'staging', status: 'error', error: 'GitHub environment "staging" not found in my-org/my-app' },
    ])).toEqual([
      'GitHub Secrets (my-org/my-app):',
      '  STORAGE_KEY: OK',
      '',
      'GitHub Secrets (my-org/my-app [production-deploy]):',
      '  STORAGE_KEY: OK',
      '',
      'GitHub Secrets (my-org/my-app [staging]):',
      '  STORAGE_KEY: ERROR (GitHub environment "staging" not found in my-org/my-app)',
      '',
    ])
  })
})

describe('formatGitHubReconcile', () => {
  it('shows the environment beside the repository, and repository targets as before', () => {
    expect(formatGitHubReconcile([
      { secretName: 'DEPLOY_KEY', repo: 'my-org/my-app', status: 'ok' },
      { secretName: 'STORAGE_KEY', repo: 'my-org/my-app', githubEnvironment: 'production-deploy', status: 'updated' },
      { secretName: 'STORAGE_KEY', repo: 'my-org/my-app', githubEnvironment: 'staging', status: 'error', error: 'GitHub operation failed: x' },
    ])).toEqual([
      '',
      'GitHub Secret Reconciliation:',
      '  = DEPLOY_KEY (my-org/my-app): in sync',
      '  + STORAGE_KEY (my-org/my-app [production-deploy]): updated',
      '  x STORAGE_KEY (my-org/my-app [staging]): error — GitHub operation failed: x',
      '',
    ])
  })

  it('prints nothing for no results', () => {
    expect(formatGitHubReconcile([])).toEqual([])
    expect(formatGitHubVerification([])).toEqual([])
  })
})
