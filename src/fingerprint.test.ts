import { describe, it, expect } from 'vitest'
import { createHmac } from 'node:crypto'
import {
  computeFingerprint, computeKeyedFingerprint, extractFingerprint, fingerprintFor, isUnkeyedFingerprint,
  type FingerprintTarget,
} from './fingerprint.js'

describe('computeFingerprint', () => {
  it('returns fp: prefix followed by 16 hex chars', () => {
    const result = computeFingerprint('my-secret-value')
    expect(result).toMatch(/^fp:[0-9a-f]{16}$/)
  })

  it('returns the same fingerprint for the same input', () => {
    const a = computeFingerprint('hello')
    const b = computeFingerprint('hello')
    expect(a).toBe(b)
  })

  it('returns different fingerprints for different inputs', () => {
    const a = computeFingerprint('secret-A')
    const b = computeFingerprint('secret-B')
    expect(a).not.toBe(b)
  })
})

describe('extractFingerprint', () => {
  it('returns fingerprint string when comment starts with fp:', () => {
    const result = extractFingerprint('fp:a1b2c3d4e5f6a7b8')
    expect(result).toBe('fp:a1b2c3d4e5f6a7b8')
  })

  it('returns null when comment is undefined', () => {
    expect(extractFingerprint(undefined)).toBeNull()
  })

  it('returns null when comment is empty', () => {
    expect(extractFingerprint('')).toBeNull()
  })

  it('returns null when comment does not start with fp:', () => {
    expect(extractFingerprint('some other comment')).toBeNull()
  })
})

describe('computeKeyedFingerprint', () => {
  const KEY = 'a-long-random-fingerprint-key'
  const repository: FingerprintTarget = { owner: 'my-org', repo: 'my-app', secretName: 'DEPLOY_KEY' }
  const environment: FingerprintTarget = { ...repository, githubEnvironment: 'production-deploy' }

  it('is fp2: and the 64 hex characters of an HMAC-SHA-256', () => {
    expect(computeKeyedFingerprint(KEY, repository, 'my-secret-value')).toMatch(/^fp2:[0-9a-f]{64}$/)
  })

  it('is the HMAC, under the key, of owner, repository, environment, secret name and value as a JSON list', () => {
    const hmac = (message: string) => `fp2:${createHmac('sha256', KEY).update(message).digest('hex')}`
    expect(computeKeyedFingerprint(KEY, repository, 'v1')).toBe(hmac('["my-org","my-app",null,"DEPLOY_KEY","v1"]'))
    expect(computeKeyedFingerprint(KEY, environment, 'v1')).toBe(hmac('["my-org","my-app","production-deploy","DEPLOY_KEY","v1"]'))
  })

  it('is the same for the same key, target and value', () => {
    expect(computeKeyedFingerprint(KEY, { ...environment }, 'v1')).toBe(computeKeyedFingerprint(KEY, environment, 'v1'))
  })

  it('changes with the value, and with the key', () => {
    const fingerprint = computeKeyedFingerprint(KEY, repository, 'v1')
    expect(computeKeyedFingerprint(KEY, repository, 'v2')).not.toBe(fingerprint)
    expect(computeKeyedFingerprint('another-long-random-key', repository, 'v1')).not.toBe(fingerprint)
  })

  it('differs for one value at two targets: another owner, repository, environment or secret name', () => {
    const fingerprints = [
      repository,
      { ...repository, owner: 'other-org' },
      { ...repository, repo: 'other-app' },
      { ...repository, secretName: 'OTHER_KEY' },
      environment,
      { ...environment, githubEnvironment: 'staging' },
    ].map((target) => computeKeyedFingerprint(KEY, target, 'the-same-value'))
    expect(new Set(fingerprints).size).toBe(fingerprints.length)
  })

  it('cannot be made equal by moving characters from one part to the next', () => {
    const at = (target: FingerprintTarget, value: string) => computeKeyedFingerprint(KEY, target, value)
    expect(at({ owner: 'ab', repo: 'c', secretName: 'S' }, 'v')).not.toBe(at({ owner: 'a', repo: 'bc', secretName: 'S' }, 'v'))
    expect(at({ owner: 'o', repo: 'r', secretName: 'S' }, 'Tv')).not.toBe(at({ owner: 'o', repo: 'r', secretName: 'ST' }, 'v'))
    // A repository target is not an environment target whose name is empty, or is the text "null".
    expect(at({ owner: 'o', repo: 'r', secretName: 'S' }, 'v')).not.toBe(at({ owner: 'o', repo: 'r', secretName: 'S', githubEnvironment: '' }, 'v'))
    expect(at({ owner: 'o', repo: 'r', secretName: 'S' }, 'v')).not.toBe(at({ owner: 'o', repo: 'r', secretName: 'S', githubEnvironment: 'null' }, 'v'))
    // A separator inside a name stays inside it.
    expect(at({ owner: 'o', repo: 'r","x', secretName: 'S' }, 'v')).not.toBe(at({ owner: 'o', repo: 'r', githubEnvironment: 'x', secretName: 'S' }, 'v'))
  })

  it('never equals the fingerprint without a key', () => {
    expect(computeKeyedFingerprint(KEY, repository, 'v1')).not.toBe(computeFingerprint('v1'))
    expect(computeKeyedFingerprint('', repository, 'v1')).not.toBe(computeFingerprint('v1'))
  })
})

describe('fingerprintFor', () => {
  const target: FingerprintTarget = { owner: 'my-org', repo: 'my-app', secretName: 'DEPLOY_KEY' }

  it('without a key is the fingerprint there always was', () => {
    expect(fingerprintFor(undefined, target, 'v1')).toBe(computeFingerprint('v1'))
    expect(fingerprintFor(undefined, { ...target, githubEnvironment: 'production-deploy' }, 'v1')).toBe(computeFingerprint('v1'))
  })

  it('with a key is the keyed one, for that target', () => {
    expect(fingerprintFor('key', target, 'v1')).toBe(computeKeyedFingerprint('key', target, 'v1'))
  })
})

describe('isUnkeyedFingerprint', () => {
  it('tells an fp: fingerprint from an fp2: one, and from anything else', () => {
    expect(isUnkeyedFingerprint(computeFingerprint('v1'))).toBe(true)
    expect(isUnkeyedFingerprint(computeKeyedFingerprint('key', { owner: 'o', repo: 'r', secretName: 'S' }, 'v1'))).toBe(false)
    expect(isUnkeyedFingerprint('something else')).toBe(false)
    expect(isUnkeyedFingerprint('')).toBe(false)
  })
})
