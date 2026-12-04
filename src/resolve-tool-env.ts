import type { SecretStore } from './types.js'

/**
 * The credentials the tool itself reads from the environment. They are the
 * only names `toolEnv` in rotation.yaml may give a value: any other name
 * would let a config change set a variable that the tool, a library or a
 * program it starts reads for another purpose.
 */
export const TOOL_ENV_NAMES = ['NEON_API_KEY', 'GITHUB_TOKEN'] as const

export type ToolEnvName = (typeof TOOL_ENV_NAMES)[number]

/** The tool's own credentials, by name. One that is not available is left out. */
export type ToolCredentials = Partial<Record<ToolEnvName, string>>

function isToolEnvName(name: string): name is ToolEnvName {
  return (TOOL_ENV_NAMES as readonly string[]).includes(name)
}

/**
 * What is wrong with a `toolEnv` name, as a whole message, or undefined for
 * an accepted one. JSON quoting keeps a control character in the name out of
 * the terminal.
 */
export function toolEnvNameProblem(name: string): string | undefined {
  if (isToolEnvName(name)) return undefined
  const hint = name === 'OP_VAULT' ? '; name the 1Password vault with the `vault` key' : ''
  return `toolEnv ${JSON.stringify(name)}: toolEnv accepts only ${TOOL_ENV_NAMES.join(' and ')}${hint}`
}

/**
 * Returns the tool's own credentials: each of `TOOL_ENV_NAMES` from `env`
 * when it is set there, and otherwise from its `toolEnv` reference, read from
 * 1Password. A variable in the environment wins, and its reference is then
 * not read at all.
 *
 * Nothing is written to `process.env`. The values are returned to the caller
 * and go to the adapters that use them, so a program the tool starts later
 * (`op`, `gh`, `osascript`) does not inherit them.
 *
 * Throws for a name that is not accepted, before any reference is read.
 * Validation refuses such a rotation.yaml; this covers a caller that skipped
 * it.
 */
export async function resolveToolEnv(
  toolEnv: Record<string, string> | undefined,
  secrets: SecretStore,
  // biome-ignore lint/nursery/noProcessEnv: the environment is read here, once, and never written
  env: Record<string, string | undefined> = process.env,
): Promise<ToolCredentials> {
  const entries = Object.entries(toolEnv ?? {})
  for (const [key] of entries) {
    const problem = toolEnvNameProblem(key)
    if (problem) throw new Error(problem)
  }

  const credentials: ToolCredentials = {}
  for (const name of TOOL_ENV_NAMES) {
    const fromEnv = env[name]
    if (fromEnv) credentials[name] = fromEnv
  }

  for (const [key, value] of entries) {
    if (!isToolEnvName(key) || credentials[key]) continue

    let resolved: string
    try {
      resolved = secrets.canResolve(value) ? await secrets.resolve(value) : value
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(
        `Failed to resolve toolEnv.${key}: ${msg}\nHint: Run \`op signin\` or set ${key} in your environment.`,
      )
    }
    if (resolved) credentials[key] = resolved
  }
  return credentials
}
