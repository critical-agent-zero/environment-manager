import { createInterface } from 'node:readline'
import { neonBranchId } from './environments.js'
import { rotatesSecret } from './rotate.js'
import type { DatabaseRotationConfig, SecretRotationConfig } from './types.js'

/** One thing `rotate --apply` is about to change. */
export interface PlannedRotation {
  name: string
  kind: 'database' | 'secret'
  /** What rotating it does, for the list shown before the question. */
  detail: string
}

/**
 * What `rotate <env> --apply` would rotate out of a selection: every database
 * with a branch for the environment, and every secret `rotateSecret` does not
 * skip. It reads only the config, so the list can be shown, and the question
 * asked, before any credential is loaded.
 */
export function planRotation(
  databases: DatabaseRotationConfig[],
  secrets: SecretRotationConfig[],
  env: string,
): PlannedRotation[] {
  const plan: PlannedRotation[] = []
  for (const db of databases) {
    const branchId = neonBranchId(db, env)
    if (!branchId) continue
    plan.push({
      name: db.name,
      kind: 'database',
      detail: `database, Neon branch ${branchId}: the current password of ${db.neon.roleName} stops working`,
    })
  }
  for (const secret of secrets) {
    if (!rotatesSecret(secret, env)) continue
    plan.push({ name: secret.name, kind: 'secret', detail: `secret (${secret.type})` })
  }
  return plan
}

/** The previous client secret `rotate --clear-previous` clears once the rotation is in the database. */
export interface PendingClear {
  /** The `idp-client` secret that is rotated. */
  secretName: string
  /** Its client in the provider's database. */
  clientId: string
}

/**
 * The lines `rotate --apply` prints before it asks or acts. With
 * `pendingClear`, the list ends with the previous client secret that is
 * cleared after the rotation. That is not an item of its own: it follows the
 * rotation of a secret the list already has, so the count in the question
 * stays the number of rotations.
 */
export function formatRotationPlan(plan: PlannedRotation[], env: string, pendingClear?: PendingClear): string[] {
  if (plan.length === 0) return [`Nothing to rotate in ${env}.`]
  const width = Math.max(...plan.map((item) => item.name.length))
  const lines = [
    `About to rotate in ${env}:`,
    ...plan.map((item) => `  ${item.name.padEnd(width)}  ${item.detail}`),
  ]
  if (pendingClear) {
    lines.push(
      `Then clear the previous client secret of ${pendingClear.clientId} (${pendingClear.secretName}): `
      + 'clients that still use the old value stop authenticating.',
    )
  }
  return lines
}

/** How `rotate --apply` finds out whether it can ask, and asks. Tests pass their own. */
export interface ConfirmIO {
  /** Whether there is a person to ask: stdin and stdout are both terminals. */
  isInteractive(): boolean
  /** Shows the question and resolves with the line typed in answer; '' when the input ends first. */
  ask(question: string): Promise<string>
}

/**
 * Asks `question` on a terminal's streams and resolves with the line typed in
 * answer. Ctrl-D, Ctrl-C and the end of the input close the interface without
 * an answer: that resolves with '', which is a no.
 */
export function askOnTerminal(
  question: string,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input, output, terminal: true })
    let answered = false
    rl.once('close', () => {
      if (answered) return
      // Nothing was entered, so the cursor is still on the line of the question.
      output.write('\n')
      resolve('')
    })
    rl.question(question, (answer) => {
      answered = true
      rl.close()
      resolve(answer)
    })
  })
}

export const terminalIO: ConfirmIO = {
  isInteractive: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
  ask: (question) => askOnTerminal(question, process.stdin, process.stdout),
}

/**
 * - `confirmed`: go ahead.
 * - `declined`: a person was asked and did not answer `y`.
 * - `needs-yes`: nobody can be asked, and `--yes` was not given.
 */
export type Confirmation = 'confirmed' | 'declined' | 'needs-yes'

/**
 * Decides whether `rotate --apply` goes ahead with `count` planned rotations.
 *
 * `--yes` goes ahead without a question. Otherwise, where nobody can be asked
 * the answer is `needs-yes` whatever the count, so that a cron line without
 * `--yes` fails on its first run and not on the first day something is due.
 * In a terminal the question is asked, and only `y` confirms; with nothing to
 * rotate there is nothing to ask.
 */
export async function confirmRotation(
  count: number,
  env: string,
  opts: { yes?: boolean },
  io: ConfirmIO = terminalIO,
): Promise<Confirmation> {
  if (opts.yes) return 'confirmed'
  if (!io.isInteractive()) return 'needs-yes'
  if (count === 0) return 'confirmed'
  const answer = await io.ask(`Rotate ${count} item(s) in ${env}? [y/N] `)
  return answer.trim().toLowerCase() === 'y' ? 'confirmed' : 'declined'
}

/** What to tell the user when a rotation does not go ahead. */
export function confirmationRefusal(confirmation: Exclude<Confirmation, 'confirmed'>): string {
  return confirmation === 'declined'
    ? 'Not confirmed: nothing was rotated.'
    : 'Error: rotate --apply asks before it rotates, and this is not a terminal, so it cannot ask: nothing was rotated. Add --yes to rotate without the question.'
}
