/**
 * Resolve the 1Password field label for a secret in a given environment.
 *
 * Convention: preview appends `_preview`; production and every other
 * environment use the base field name. A configured field may already end in
 * `_preview`, so guard against doubling it.
 */
export function resolveOpField(field: string, env: string): string {
  if (env === 'preview' && !field.endsWith('_preview')) {
    return `${field}_preview`
  }
  return field
}

/**
 * Throws for a value that would start a positional argument of an `op`
 * command with `-`: op would read it as an option, not as the item or the
 * name it is meant to be. Validation refuses such a rotation.yaml; this
 * covers a caller that skipped it. `what` names the value in the error.
 */
export function assertOpArgument(value: string, what: string): void {
  if (String(value).startsWith('-')) {
    throw new Error(`${what} ${JSON.stringify(value)} starts with "-": op would read it as an option`)
  }
}

/**
 * Read a field from a 1Password item.
 *
 * When a vault is known (the OP_VAULT environment variable, set directly or
 * from the `vault` key in rotation.yaml), uses `op read` with a constructed
 * op:// URI — more reliable than `op item get --fields`, which can return
 * extra formatting or hide concealed field values, and it preserves
 * section.field notation (e.g. "api.key" → "api/key").
 *
 * Without a vault, falls back to `op item get` by item ID, which is unique
 * across the account; section qualifiers are reduced to the bare field label.
 */
export async function readOpItemField(itemId: string, field: string): Promise<string> {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const execFileAsync = promisify(execFile)
  const vault = process.env.OP_VAULT
  if (vault) {
    const pathSegments = field.split('.').join('/')
    const { stdout } = await execFileAsync('op', ['read', `op://${vault}/${itemId}/${pathSegments}`])
    return stdout.trim()
  }
  assertOpArgument(itemId, '1Password item')
  const label = field.includes('.') ? field.split('.').pop()! : field
  const { stdout } = await execFileAsync('op', ['item', 'get', itemId, '--fields', `label=${label}`, '--reveal'])
  return stdout.trim()
}
