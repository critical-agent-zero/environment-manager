import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { dataDir, loadRotationState, saveRotationState, stateFile } from './rotation-state.js'

const execFileAsync = promisify(execFile)

export const PACKAGE_NAME = '@critical-labs/environment-manager'
const REGISTRY = 'https://registry.npmjs.org/'
const CONFIG_REL = join('.environment-manager', 'rotation.yaml')

export function packageVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'))
  return pkg.version
}

export function scheduleLabel(repoRoot: string, env: string): string {
  const slug = basename(repoRoot).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return `com.critical-labs.environment-manager.${slug}.${env}`
}

export function scheduledCommand(nodePath: string, cliPath: string, env: string): string[] {
  // --yes: the job has no terminal, and `rotate --apply` rotates nothing there without it.
  return [nodePath, cliPath, 'rotate', env, '--due', '--apply', '--notify', '--yes']
}

/** Reads a file whole. Tests pass their own to see what is read, and how often. */
export type FileReader = (path: string) => Buffer

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Where `schedule install` records the SHA-256 of the snapshot it took: beside the snapshot directory. */
function approvalFile(data: string): string {
  return join(data, 'approved.json')
}

/** The SHA-256 recorded in approved.json; undefined when the file is missing, cannot be read or records none. */
function approvedSha256(data: string, read: FileReader = readFileSync): string | undefined {
  try {
    const recorded: unknown = JSON.parse(read(approvalFile(data)).toString('utf-8'))?.sha256
    return typeof recorded === 'string' && /^[0-9a-f]{64}$/.test(recorded) ? recorded : undefined
  } catch {
    return undefined
  }
}

/**
 * Copy the repository's rotation.yaml into the data directory, and record the
 * SHA-256 of the copied bytes in approved.json beside it. The scheduled job
 * reads only this copy, and only while it has that hash: a change to the
 * repository (a pulled commit, a checked-out branch) takes effect only when
 * someone re-runs `schedule install`.
 *
 * `config` is the file as the caller has read it. `schedule install` hands
 * over the bytes it validated, and the repository's file is then not read
 * here: what is copied and approved is what was checked, not a later state
 * of the file.
 */
export function snapshotConfig(repoRoot: string, data: string, config?: Buffer): string {
  const source = join(repoRoot, CONFIG_REL)
  if (!config && !existsSync(source)) throw new Error(`no ${CONFIG_REL} in ${repoRoot}`)
  // One read: the bytes that are written are the bytes that are hashed. It
  // comes before the earlier snapshot is removed, so a file that cannot be
  // read leaves that snapshot and its approval as they were.
  const bytes = config ?? readFileSync(source)
  const dir = join(data, 'config')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, '.environment-manager'), { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, CONFIG_REL), bytes, { mode: 0o600 })
  writeFileSync(approvalFile(data), JSON.stringify({
    sha256: sha256(bytes),
    approvedAt: new Date().toISOString(),
  }, null, 2) + '\n', { mode: 0o600 })
  return dir
}

/** The scheduled job's copy of rotation.yaml is not one `schedule install` approved. */
export class SnapshotNotApprovedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SnapshotNotApprovedError'
  }
}

/**
 * The bytes of the rotation.yaml in `snapshotDir`, the scheduled job's working
 * directory, if they are the ones `schedule install` approved: their SHA-256
 * is the one in approved.json, one level above. Throws SnapshotNotApprovedError
 * otherwise, and when either file cannot be read.
 *
 * The copy is read once and the bytes that were hashed are returned, so the
 * caller parses what was compared and not a second read of a file that may
 * have changed in between.
 *
 * This catches a copy that has drifted from its approval. It does not stop
 * someone who can write as the same user: they can change approved.json too.
 */
export function readApprovedSnapshot(snapshotDir: string, read: FileReader = readFileSync): Buffer {
  const data = dirname(snapshotDir)
  const approved = approvedSha256(data, read)
  if (!approved) {
    throw new SnapshotNotApprovedError(
      `cannot tell whether the schedule's copy of rotation.yaml is the one \`schedule install\` approved: ${approvalFile(data)} is missing, cannot be read or records no SHA-256`,
    )
  }
  const copy = join(snapshotDir, CONFIG_REL)
  let bytes: Buffer
  try {
    bytes = read(copy)
  } catch {
    throw new SnapshotNotApprovedError(`cannot read the schedule's copy of rotation.yaml, ${copy}`)
  }
  if (sha256(bytes) !== approved) {
    throw new SnapshotNotApprovedError(
      `the schedule's copy of rotation.yaml has changed since \`schedule install\` approved it: ${copy} does not have the SHA-256 recorded in ${approvalFile(data)}`,
    )
  }
  return bytes
}

/** Whether the repository's rotation.yaml differs from the one `schedule install` approved. */
export function configDrift(repoRoot: string, data: string): boolean {
  try {
    return approvedSha256(data) !== sha256(readFileSync(join(repoRoot, CONFIG_REL)))
  } catch {
    return true
  }
}

/**
 * Whether the scheduled job would refuse its own copy of rotation.yaml: the
 * copy in the data directory was changed after `schedule install`, or it or
 * approved.json is missing or cannot be read.
 */
export function snapshotDrift(data: string): boolean {
  try {
    readApprovedSnapshot(join(data, 'config'))
    return false
  } catch {
    return true
  }
}

/**
 * What `schedule status` says about the two, one line each; nothing when both
 * match the approval. `thisVersion` is the release that is asked: only a job
 * pinned to it is known to make the comparison, so only of that job does the
 * first line say that it refuses a changed copy.
 */
export function driftLines(
  status: { configChanged: boolean; snapshotChanged: boolean; pinnedVersion?: string },
  thisVersion: string,
): string[] {
  const lines: string[] = []
  if (status.snapshotChanged) {
    const effect = status.pinnedVersion === thisVersion
      ? 'A scheduled run refuses it and rotates nothing.'
      : 'This release refuses such a copy and rotates nothing; the pinned release may use it as it is.'
    lines.push(`the schedule's copy of rotation.yaml is not the one install approved: it was changed after install, or approved.json cannot be read. ${effect} Re-run install.`)
  }
  if (status.configChanged) {
    // With the copy refused, the schedule does not "still use the old copy".
    lines.push(status.snapshotChanged
      ? 'rotation.yaml in the repository does not match what install approved either. Re-running install approves it as it is now.'
      : 'rotation.yaml has changed since install; the schedule still uses the old copy. Re-run install to approve it.')
  }
  return lines
}

/**
 * Install this release into the data directory, outside the repository, so the
 * job never runs code the repository's .npmrc or node_modules could swap in.
 * npm checks each tarball against the registry's integrity hash; install
 * scripts are not run.
 */
async function installRuntime(data: string, version: string): Promise<string> {
  const prefix = join(data, `runtime-${version}`)
  const cli = join(prefix, 'node_modules', '@critical-labs', 'environment-manager', 'dist', 'cli.js')
  if (!existsSync(cli)) {
    mkdirSync(prefix, { recursive: true, mode: 0o700 })
    const npm = join(dirname(process.execPath), 'npm')
    await execFileAsync(npm, [
      'install', `${PACKAGE_NAME}@${version}`,
      '--prefix', prefix, '--registry', REGISTRY,
      '--ignore-scripts', '--save-exact', '--no-audit', '--no-fund',
    ], { cwd: prefix })
  }
  const installed = JSON.parse(readFileSync(join(dirname(dirname(cli)), 'package.json'), 'utf-8'))
  if (installed.version !== version) {
    throw new Error(`installed ${PACKAGE_NAME}@${installed.version}, expected ${version}`)
  }
  return cli
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export interface LaunchAgentSpec {
  label: string
  programArguments: string[]
  workingDirectory: string
  environment: Record<string, string>
  logPath: string
  hour: number
}

export function buildLaunchAgentPlist(spec: LaunchAgentSpec): string {
  const args = spec.programArguments.map((a) => `    <string>${xml(a)}</string>`).join('\n')
  const env = Object.entries(spec.environment)
    .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(spec.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(spec.workingDirectory)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${spec.hour}</integer>
    <key>Minute</key>
    <integer>0</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(spec.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(spec.logPath)}</string>
</dict>
</plist>
`
}

function findOnPath(command: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, command))) return join(dir, command)
  }
  return undefined
}

function paths(label: string) {
  return {
    plist: join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`),
    log: join(homedir(), 'Library', 'Logs', 'environment-manager', `${label.replace('com.critical-labs.environment-manager.', '')}.log`),
  }
}

function domain(): string {
  return `gui/${process.getuid?.() ?? execFileSync('id', ['-u'], { encoding: 'utf-8' }).trim()}`
}

/** What `schedule` says on a system without launchd: the command to run from cron or CI instead. */
export function unsupportedPlatformMessage(): string {
  return 'schedule uses launchd and is macOS-only; elsewhere, run `environment-manager rotate <env> --due --apply --yes` from cron or CI'
}

function assertMacOS(): void {
  if (process.platform !== 'darwin') {
    throw new Error(unsupportedPlatformMessage())
  }
}

export interface InstallResult {
  label: string
  plistPath: string
  logPath: string
  dataPath: string
  command: string[]
}

/**
 * `config` is the repository's rotation.yaml as the caller read and validated
 * it. The snapshot is taken from these bytes: the release is installed first,
 * which can take a while, and the file is not read again after it.
 */
export async function installSchedule(repoRoot: string, env: string, config: Buffer, hour = 10): Promise<InstallResult> {
  assertMacOS()
  const label = scheduleLabel(repoRoot, env)
  const { plist, log } = paths(label)
  const data = dataDir(repoRoot)
  mkdirSync(data, { recursive: true, mode: 0o700 })

  // launchd starts agents with a bare PATH: carry the directories of node, op, and gh.
  const dirs = [dirname(process.execPath)]
  for (const tool of ['op', 'gh']) {
    const found = findOnPath(tool)
    if (!found) throw new Error(`${tool} is not on PATH; rotation needs it`)
    dirs.push(dirname(found))
  }
  dirs.push('/usr/bin', '/bin', '/usr/sbin', '/sbin')

  const cli = await installRuntime(data, packageVersion())
  const configDir = snapshotConfig(repoRoot, data, config)
  // Carry existing history (including a pre-0.3.0 in-repo file) into the data directory.
  saveRotationState(repoRoot, loadRotationState(repoRoot))

  const command = scheduledCommand(process.execPath, cli, env)
  mkdirSync(dirname(plist), { recursive: true })
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 })
  writeFileSync(plist, buildLaunchAgentPlist({
    label,
    programArguments: command,
    workingDirectory: configDir,
    environment: {
      PATH: [...new Set(dirs)].join(':'),
      EM_STATE_FILE: stateFile(repoRoot),
      EM_SCHEDULED: '1',
    },
    logPath: log,
    hour,
  }), { mode: 0o600 })

  await execFileAsync('launchctl', ['bootout', `${domain()}/${label}`]).catch(() => {})
  await execFileAsync('launchctl', ['bootstrap', domain(), plist])
  return { label, plistPath: plist, logPath: log, dataPath: data, command }
}

export async function uninstallSchedule(repoRoot: string, env: string): Promise<{ label: string; removed: boolean }> {
  assertMacOS()
  const label = scheduleLabel(repoRoot, env)
  const { plist } = paths(label)
  await execFileAsync('launchctl', ['bootout', `${domain()}/${label}`]).catch(() => {})
  const removed = existsSync(plist)
  rmSync(plist, { force: true })
  return { label, removed }
}

export interface ScheduleStatus {
  label: string
  installed: boolean
  loaded: boolean
  pinnedVersion?: string
  lastExitCode?: string
  /** The repository's rotation.yaml is not the one `schedule install` approved. */
  configChanged: boolean
  /** The job's own copy of rotation.yaml is not the one `schedule install` approved: a job of this release rotates nothing. */
  snapshotChanged: boolean
  plistPath: string
  logPath: string
  logTail: string[]
}

export async function scheduleStatus(repoRoot: string, env: string): Promise<ScheduleStatus> {
  assertMacOS()
  const label = scheduleLabel(repoRoot, env)
  const { plist, log } = paths(label)
  const installed = existsSync(plist)
  const pinnedVersion = installed ? readFileSync(plist, 'utf-8').match(/runtime-([^/<]+)\//)?.[1] : undefined

  let loaded = false
  let lastExitCode: string | undefined
  try {
    const { stdout } = await execFileAsync('launchctl', ['print', `${domain()}/${label}`])
    loaded = true
    lastExitCode = stdout.match(/last exit code = (.+)/)?.[1]?.trim()
  } catch {
    // not loaded
  }

  const logTail = existsSync(log) ? readFileSync(log, 'utf-8').trimEnd().split('\n').slice(-15) : []
  return {
    label, installed, loaded, pinnedVersion, lastExitCode,
    configChanged: installed && configDrift(repoRoot, dataDir(repoRoot)),
    snapshotChanged: installed && snapshotDrift(dataDir(repoRoot)),
    plistPath: plist, logPath: log, logTail,
  }
}
