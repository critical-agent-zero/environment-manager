import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import type { SecretRotationConfig, ClaudeCodeMapping } from './types.js'

export interface ClaudeCodeReconcileResult {
  mcpServer: string
  target: string
  status: 'ok' | 'updated' | 'error'
  error?: string
}

type SecretReader = (itemId: string, field: string) => Promise<string>

/** Claude Code's own configuration file, where it keeps MCP server definitions. */
function defaultClaudeJsonPath(): string {
  return resolve(homedir(), '.claude.json')
}

interface McpServerEntry {
  env?: Record<string, string>
  headers?: Record<string, string>
  [key: string]: unknown
}

interface ClaudeJson {
  mcpServers?: Record<string, McpServerEntry>
  projects?: Record<string, { mcpServers?: Record<string, McpServerEntry>; [key: string]: unknown }>
  [key: string]: unknown
}

function readClaudeJson(path: string): ClaudeJson {
  const raw = readFileSync(path, 'utf-8')
  return JSON.parse(raw)
}

/**
 * Write the file back and make it owner-only: it now holds secret values in
 * plaintext. The mode is best effort. Claude Code writes this file too and
 * may replace it, and the values are already written by the time the mode is
 * set, so a failure there is a warning, not a failed sync.
 */
function writeClaudeJson(path: string, label: string, data: ClaudeJson): void {
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 })
  try {
    // mode only applies when the file is created; an existing file keeps its own.
    chmodSync(path, 0o600)
  } catch (err) {
    console.warn(`[sync] Could not set mode 0600 on ${label} (${(err as Error).message}); it holds secret values, so check that only you can read it`)
  }
}

/**
 * The server of that name among `servers`, if the file defines one. Only a
 * key of the file itself counts: a name such as `__proto__` or `constructor`
 * must not find what every object inherits, or the value would be set on
 * that shared object instead of in the file.
 */
function ownServer(servers: Record<string, McpServerEntry> | undefined, serverName: string): McpServerEntry | undefined {
  if (typeof servers !== 'object' || servers === null || !Object.hasOwn(servers, serverName)) return undefined
  return servers[serverName] || undefined
}

function findMcpServer(claudeJson: ClaudeJson, serverName: string): McpServerEntry | undefined {
  // Check top-level mcpServers first
  const topLevel = ownServer(claudeJson.mcpServers, serverName)
  if (topLevel) return topLevel
  // Check all project-level mcpServers
  if (claudeJson.projects) {
    for (const project of Object.values(claudeJson.projects)) {
      const server = ownServer(project.mcpServers, serverName)
      if (server) return server
    }
  }
  return undefined
}

function applyMapping(
  claudeJson: ClaudeJson,
  label: string,
  mapping: ClaudeCodeMapping,
  value: string,
): { changed: boolean; target: string } {
  const server = findMcpServer(claudeJson, mapping.mcpServer)
  if (!server) {
    throw new Error(`MCP server "${mapping.mcpServer}" not found in ${label}`)
  }

  if (mapping.envVar) {
    if (!server.env) server.env = {}
    const current = server.env[mapping.envVar]
    if (current === value) return { changed: false, target: `env.${mapping.envVar}` }
    server.env[mapping.envVar] = value
    return { changed: true, target: `env.${mapping.envVar}` }
  }

  if (mapping.header) {
    if (!server.headers) server.headers = {}
    const prefix = mapping.headerPrefix ?? ''
    const fullValue = prefix + value
    const current = server.headers[mapping.header]
    if (current === fullValue) return { changed: false, target: `headers.${mapping.header}` }
    server.headers[mapping.header] = fullValue
    return { changed: true, target: `headers.${mapping.header}` }
  }

  throw new Error(`ClaudeCode mapping for "${mapping.mcpServer}" must specify envVar or header`)
}

/**
 * Write 1Password values into the MCP server definitions of Claude Code's
 * configuration file, for every `claudeCode` mapping of the entries in `env`.
 * The file is rewritten, and set to mode 0600, only when a value changed.
 * `claudeJsonPath` is ~/.claude.json unless a caller (a test) names another file.
 */
export async function reconcileClaudeCode(
  secrets: SecretRotationConfig[],
  env: string,
  readSecret: SecretReader,
  claudeJsonPath?: string,
): Promise<ClaudeCodeReconcileResult[]> {
  const path = claudeJsonPath ?? defaultClaudeJsonPath()
  // What messages call the file: the familiar name, unless a caller chose another file.
  const label = claudeJsonPath ?? '~/.claude.json'
  const results: ClaudeCodeReconcileResult[] = []

  // Collect all mappings that need updating
  const updates: { mapping: ClaudeCodeMapping; value: string }[] = []

  for (const secret of secrets) {
    if (!secret.environments.includes(env)) continue
    if (!secret.onePassword) continue
    if (!secret.claudeCode || secret.claudeCode.length === 0) continue

    let opValue: string
    try {
      opValue = await readSecret(secret.onePassword.itemId, secret.onePassword.field)
    } catch (err) {
      for (const mapping of secret.claudeCode) {
        results.push({
          mcpServer: mapping.mcpServer,
          target: mapping.envVar ?? mapping.header ?? 'unknown',
          status: 'error',
          error: `failed to resolve 1Password value: ${err}`,
        })
      }
      continue
    }

    for (const mapping of secret.claudeCode) {
      updates.push({ mapping, value: opValue })
    }
  }

  if (updates.length === 0) return results

  // Read once, apply all changes, write once
  let claudeJson: ClaudeJson
  try {
    claudeJson = readClaudeJson(path)
  } catch (err) {
    return updates.map(({ mapping }) => ({
      mcpServer: mapping.mcpServer,
      target: mapping.envVar ?? mapping.header ?? 'unknown',
      status: 'error' as const,
      error: `failed to read ${label}: ${err}`,
    }))
  }

  let anyChanged = false
  for (const { mapping, value } of updates) {
    try {
      const { changed, target } = applyMapping(claudeJson, label, mapping, value)
      anyChanged = anyChanged || changed
      results.push({
        mcpServer: mapping.mcpServer,
        target,
        status: changed ? 'updated' : 'ok',
      })
    } catch (err) {
      results.push({
        mcpServer: mapping.mcpServer,
        target: mapping.envVar ?? mapping.header ?? 'unknown',
        status: 'error',
        error: String(err),
      })
    }
  }

  if (anyChanged) {
    writeClaudeJson(path, label, claudeJson)
  }

  return results
}
