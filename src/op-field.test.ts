import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { execFile } from 'node:child_process'
import { assertOpArgument, readOpItemField, resolveOpField } from './op-field.js'

// Nothing here may start the real op.
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}))

describe('resolveOpField', () => {
  it('appends _preview for preview when field is a bare base name', () => {
    expect(resolveOpField('session_secret', 'preview')).toBe('session_secret_preview')
  })

  it('does not double the suffix when the field already ends in _preview', () => {
    expect(resolveOpField('app_client_secret_preview', 'preview')).toBe(
      'app_client_secret_preview',
    )
  })

  it('uses the base field unchanged for production', () => {
    expect(resolveOpField('session_secret', 'production')).toBe('session_secret')
  })

  it('leaves a production-suffixed field unchanged for production', () => {
    expect(resolveOpField('admin_app_client_secret_production', 'production')).toBe(
      'admin_app_client_secret_production',
    )
  })
})

describe('assertOpArgument', () => {
  it('accepts a name op takes as it is', () => {
    for (const value of ['Deploy key', 'abcdefghijklmnopqrstuvwxyz', 'api.key', 'a-b']) {
      expect(() => assertOpArgument(value, '1Password item')).not.toThrow()
    }
  })

  it('refuses one that starts with "-"', () => {
    expect(() => assertOpArgument('-x', '1Password item')).toThrow('1Password item "-x" starts with "-": op would read it as an option')
    expect(() => assertOpArgument('--vault=Other', '1Password item')).toThrow('op would read it as an option')
  })
})

describe('readOpItemField', () => {
  let vault: string | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    vault = process.env.OP_VAULT
    delete process.env.OP_VAULT
  })

  afterEach(() => {
    if (vault === undefined) delete process.env.OP_VAULT
    else process.env.OP_VAULT = vault
  })

  it('without a vault, refuses an item that op would read as an option, without starting op', async () => {
    await expect(readOpItemField('--vault=Other', 'credential')).rejects.toThrow(
      '1Password item "--vault=Other" starts with "-": op would read it as an option',
    )
    expect(vi.mocked(execFile)).not.toHaveBeenCalled()
  })
})
