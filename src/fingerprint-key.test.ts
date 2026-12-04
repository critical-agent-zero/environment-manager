import { describe, it, expect, vi } from 'vitest'
import { fingerprintKeyReader } from './fingerprint-key.js'
import type { SecretStore } from './types.js'

const REFERENCE = 'op://My Vault/environment-manager/fingerprint_key'

function store(resolve: (reference: string) => Promise<string>): SecretStore {
  return {
    canResolve: (value) => value.startsWith('op://'),
    resolve: vi.fn(resolve),
    write: vi.fn(),
  }
}

describe('fingerprintKeyReader', () => {
  it('is undefined when rotation.yaml has no fingerprintKey, and reads nothing', () => {
    const secrets = store(async () => 'never')
    expect(fingerprintKeyReader({}, secrets)).toBeUndefined()
    expect(fingerprintKeyReader({ fingerprintKey: undefined }, secrets)).toBeUndefined()
    expect(secrets.resolve).not.toHaveBeenCalled()
  })

  it('reads nothing until the key is asked for', async () => {
    const secrets = store(async () => 'the-key')
    const read = fingerprintKeyReader({ fingerprintKey: REFERENCE }, secrets)
    expect(read).toBeTypeOf('function')
    expect(secrets.resolve).not.toHaveBeenCalled()

    expect(await read!()).toBe('the-key')
    expect(secrets.resolve).toHaveBeenCalledWith(REFERENCE)
  })

  it('reads the reference once, however often the key is asked for', async () => {
    const secrets = store(async () => 'the-key')
    const read = fingerprintKeyReader({ fingerprintKey: REFERENCE }, secrets)!
    expect(await Promise.all([read(), read()])).toEqual(['the-key', 'the-key'])
    expect(await read()).toBe('the-key')
    expect(secrets.resolve).toHaveBeenCalledTimes(1)
  })

  it('rejects, naming fingerprintKey, when the reference cannot be read', async () => {
    const secrets = store(async (reference) => {
      throw new Error(`Failed to resolve 1Password reference ${reference}: not signed in`)
    })
    const read = fingerprintKeyReader({ fingerprintKey: REFERENCE }, secrets)!
    await expect(read()).rejects.toThrow(`Failed to read fingerprintKey: Failed to resolve 1Password reference ${REFERENCE}: not signed in`)
    await expect(read()).rejects.toThrow(/No fingerprint is made without the key/)
  })

  it('does not try again after a failure: every later call fails the same way', async () => {
    const secrets = store(async () => {
      throw new Error('not signed in')
    })
    const read = fingerprintKeyReader({ fingerprintKey: REFERENCE }, secrets)!
    await expect(read()).rejects.toThrow(/fingerprintKey/)
    await expect(read()).rejects.toThrow(/fingerprintKey/)
    expect(secrets.resolve).toHaveBeenCalledTimes(1)
  })

  it('rejects an empty key, which would be no key at all', async () => {
    const read = fingerprintKeyReader({ fingerprintKey: REFERENCE }, store(async () => ''))!
    await expect(read()).rejects.toThrow(`fingerprintKey: the field ${JSON.stringify(REFERENCE)} is empty`)
  })

  it('refuses a value that is not a reference rather than use it as the key', async () => {
    // Validation refuses such a rotation.yaml; this covers a caller that skipped it.
    const secrets = store(async () => 'never')
    const read = fingerprintKeyReader({ fingerprintKey: 'a-literal-key' }, secrets)!
    await expect(read()).rejects.toThrow('fingerprintKey must be an op:// reference, not a literal value')
    expect(secrets.resolve).not.toHaveBeenCalled()
  })
})
