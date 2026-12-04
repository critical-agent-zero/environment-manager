import { describe, it, expect } from 'vitest'
import { parseExpiresIn, serviceAccountExpiry, serviceAccountName } from './new-service-account.js'

const AT = new Date('2026-12-04T14:35:44.123Z')

describe('serviceAccountName', () => {
  it('adds the UTC date and time of the rotation to the configured name', () => {
    expect(serviceAccountName('my-app-automation', AT)).toBe('my-app-automation-20261204T143544Z')
  })

  it('uses UTC whatever the time zone of the date it is given', () => {
    expect(serviceAccountName('my-app-automation', new Date('2026-12-04T23:59:59-05:00'))).toBe('my-app-automation-20261205T045959Z')
  })

  it('gives two rotations at different times different names', () => {
    const first = serviceAccountName('my-app-automation', AT)
    const second = serviceAccountName('my-app-automation', new Date(AT.getTime() + 1000))
    expect(second).toBe('my-app-automation-20261204T143545Z')
    expect(second).not.toBe(first)
  })

  it('gives two rotations in the same second different names, when told which names are in use', () => {
    const first = serviceAccountName('my-app-automation', AT)
    const second = serviceAccountName('my-app-automation', AT, [first])
    const third = serviceAccountName('my-app-automation', AT, [first, second])

    expect(second).toBe('my-app-automation-20261204T143544Z-2')
    expect(third).toBe('my-app-automation-20261204T143544Z-3')
  })

  it('keeps the configured name as it is, spaces included', () => {
    expect(serviceAccountName('My App automation', AT)).toBe('My App automation-20261204T143544Z')
  })
})

describe('parseExpiresIn', () => {
  it.each([
    ['90d', 90 * 86_400_000],
    ['12w', 12 * 7 * 86_400_000],
    ['2160h', 2160 * 3_600_000],
    ['30m', 30 * 60_000],
    ['45s', 45_000],
    ['1w2d', 9 * 86_400_000],
    ['1h30m', 90 * 60_000],
  ])('reads %s as a duration', (text, ms) => {
    expect(parseExpiresIn(text)).toBe(ms)
  })

  it.each([
    '3 months', '90', '90 days', '90D', '1.5h', 'never', '', ' 90d', '90d ', '-90d', '10ms', '0d', 'd',
  ])('does not guess at %j', (text) => {
    expect(parseExpiresIn(text)).toBeUndefined()
  })

  it('does not throw for a value that is not text', () => {
    expect(parseExpiresIn(90 as unknown as string)).toBeUndefined()
    expect(parseExpiresIn(undefined as unknown as string)).toBeUndefined()
  })
})

describe('serviceAccountExpiry', () => {
  it('is the creation time plus expiresIn', () => {
    expect(serviceAccountExpiry(AT, '90d')).toBe('2027-03-04T14:35:44.123Z')
    expect(serviceAccountExpiry(AT, '1w2d')).toBe('2026-12-13T14:35:44.123Z')
  })

  it('is null for an expiresIn the tool cannot parse', () => {
    expect(serviceAccountExpiry(AT, '3 months')).toBeNull()
  })

  it('is null for a duration that leads past the last date there is', () => {
    expect(serviceAccountExpiry(AT, '99999999999999999999w')).toBeNull()
  })
})
