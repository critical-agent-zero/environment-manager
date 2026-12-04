import { describe, it, expect } from 'vitest'
import { pathSegment } from './path-segment.js'

describe('pathSegment', () => {
  it('leaves an ordinary identifier as it is', () => {
    for (const value of ['my-org', 'my.app_2', 'SESSION_SECRET', 'br-production-id', '.github']) {
      expect(pathSegment(value, 'identifier')).toBe(value)
    }
  })

  it.each(['my-org/other', 'a/../b', 'x?y=1', 'x#y', 'x y', '%2e%2e', 'x\\y', 'x;y'])('keeps %j inside one segment', (value) => {
    const url = new URL(`https://api.example.test/before/${pathSegment(value, 'identifier')}/after`)
    const segments = url.pathname.split('/')
    expect(segments).toHaveLength(4)
    expect(segments[1]).toBe('before')
    expect(decodeURIComponent(segments[2])).toBe(value)
    expect(segments[3]).toBe('after')
    expect(url.search).toBe('')
    expect(url.hash).toBe('')
  })

  it.each(['.', '..', ''])('refuses %j, which no encoding keeps in place', (value) => {
    expect(() => pathSegment(value, 'repository')).toThrow(`repository ${JSON.stringify(value)} cannot be part of a URL path`)
  })

  it('refuses a value that is not text', () => {
    expect(() => pathSegment(undefined as never, 'repository')).toThrow('repository undefined cannot be part of a URL path')
  })
})
