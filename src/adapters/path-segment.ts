/**
 * One segment of a URL path, built from an identifier.
 *
 * The identifier is percent-encoded, so a `/`, `?` or `#` in it stays inside
 * the segment instead of ending it. `.` and `..` cannot be encoded away: a URL
 * parser resolves them, percent-encoded or not, and the request would go to
 * another path with the same token. They are refused, and so is an empty
 * value, which would move every later segment up by one.
 *
 * `what` names the identifier in the error.
 */
export function pathSegment(value: string, what: string): string {
  if (typeof value !== 'string' || value === '' || value === '.' || value === '..') {
    throw new Error(`${what} ${JSON.stringify(value)} cannot be part of a URL path`)
  }
  return encodeURIComponent(value)
}
