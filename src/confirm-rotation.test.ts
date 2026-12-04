import { describe, it, expect, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import {
  askOnTerminal,
  confirmRotation,
  confirmationRefusal,
  formatRotationPlan,
  planRotation,
  type ConfirmIO,
} from './confirm-rotation.js'
import { rotateSecret, rotatesSecret } from './rotate.js'
import type { Adapters, DatabaseRotationConfig, SecretRotationConfig } from './types.js'

const main: DatabaseRotationConfig = {
  name: 'main',
  neon: { projectId: 'proj-main', productionBranchId: 'br-main-prod', previewBranchId: 'br-main-preview', roleName: 'app_user' },
  onePassword: { itemId: 'main-item', field: 'connection_string' },
}

const analytics: DatabaseRotationConfig = {
  name: 'analytics',
  neon: { projectId: 'proj-analytics', branches: { production: 'br-analytics-prod', staging: 'br-analytics-prod' }, roleName: 'reporting' },
  onePassword: { itemId: 'analytics-item', field: 'connection_string' },
}

function secret(name: string, overrides: Partial<SecretRotationConfig> = {}): SecretRotationConfig {
  return { name, type: 'random', environments: ['production'], ...overrides }
}

describe('planRotation', () => {
  it('lists each database with the branch whose password is reset, and says the current one stops working', () => {
    expect(planRotation([main, analytics], [], 'production')).toEqual([
      { name: 'main', kind: 'database', detail: 'database, Neon branch br-main-prod: the current password of app_user stops working' },
      { name: 'analytics', kind: 'database', detail: 'database, Neon branch br-analytics-prod: the current password of reporting stops working' },
    ])
  })

  it('names the branch of the environment asked for', () => {
    expect(planRotation([main], [], 'preview')[0].detail).toContain('Neon branch br-main-preview:')
  })

  it('leaves out a database with no branch for the environment: it is not rotated there', () => {
    expect(planRotation([main, analytics], [], 'staging').map((item) => item.name)).toEqual(['analytics'])
    expect(planRotation([main, analytics], [], 'preview').map((item) => item.name)).toEqual(['main'])
  })

  it('lists each secret with its type, after the databases', () => {
    const plan = planRotation([main], [secret('session-secret'), secret('web-client-secret', { type: 'idp-client' })], 'production')
    expect(plan.map((item) => `${item.kind} ${item.name}`)).toEqual(['database main', 'secret session-secret', 'secret web-client-secret'])
    expect(plan[1].detail).toBe('secret (random)')
    expect(plan[2].detail).toBe('secret (idp-client)')
  })

  it('leaves out the secrets rotateSecret skips', () => {
    const plan = planRotation([], [
      secret('elsewhere', { environments: ['preview'] }),
      secret('manual-key', { type: 'external' }),
      secret('pinned', { skipRotation: true }),
      secret('session-secret'),
    ], 'production')
    expect(plan.map((item) => item.name)).toEqual(['session-secret'])
  })

  it('is empty for an empty selection', () => {
    expect(planRotation([], [], 'production')).toEqual([])
  })
})

describe('rotatesSecret', () => {
  const adapters: Adapters = { secrets: { canResolve: () => false, resolve: vi.fn(), write: vi.fn() } }
  const TYPES: SecretRotationConfig['type'][] = ['random', 'idp-client', 'external', 'op-service-account', 'github-pat']

  // A dry run of rotateSecret answers `dry-run` for exactly what it would act on.
  const cases = TYPES.flatMap((type) => [
    secret(`${type}`, { type }),
    secret(`${type}-skipped`, { type, skipRotation: true }),
    secret(`${type}-elsewhere`, { type, environments: ['preview'] }),
  ])

  it.each(cases.map((c) => [c.name, c] as const))('agrees with a dry run of rotateSecret: %s', async (_name, candidate) => {
    const outcome = await rotateSecret(candidate, 'production', adapters, true)
    expect(rotatesSecret(candidate, 'production')).toBe(outcome.some((o) => o.status === 'dry-run'))
  })

  it('is true for a type whose rotation then fails: it is attempted, not skipped', () => {
    expect(rotatesSecret(secret('deploy-key', { type: 'github-pat' }), 'production')).toBe(true)
  })
})

describe('formatRotationPlan', () => {
  it('heads the list with the environment and aligns the names', () => {
    const plan = planRotation([main], [secret('session-secret')], 'production')
    expect(formatRotationPlan(plan, 'production')).toEqual([
      'About to rotate in production:',
      '  main            database, Neon branch br-main-prod: the current password of app_user stops working',
      '  session-secret  secret (random)',
    ])
  })

  it('says so when there is nothing to rotate', () => {
    expect(formatRotationPlan([], 'preview')).toEqual(['Nothing to rotate in preview.'])
  })

  describe('with a pending --clear-previous', () => {
    const webClient = secret('web-client-secret', { type: 'idp-client', oidcClientId: 'web-app', idpDatabase: 'main' })

    it('ends the list with the previous client secret that will be cleared, and what that does', () => {
      const plan = planRotation([], [webClient], 'production')
      expect(formatRotationPlan(plan, 'production', { secretName: 'web-client-secret', clientId: 'web-app' })).toEqual([
        'About to rotate in production:',
        '  web-client-secret  secret (idp-client)',
        'Then clear the previous client secret of web-app (web-client-secret): clients that still use the old value stop authenticating.',
      ])
    })

    it('leaves the items of the list, and so the count in the question, as they are', () => {
      const plan = planRotation([main], [webClient], 'production')
      const lines = formatRotationPlan(plan, 'production', { secretName: 'web-client-secret', clientId: 'web-app' })
      expect(lines.filter((l) => l.startsWith('  '))).toHaveLength(plan.length)
      expect(lines.at(-1)).toMatch(/^Then clear the previous client secret of web-app/)
    })

    it('has no such line without one', () => {
      const plan = planRotation([], [webClient], 'production')
      expect(formatRotationPlan(plan, 'production').join('\n')).not.toContain('previous client secret')
      expect(formatRotationPlan(plan, 'production', undefined).join('\n')).not.toContain('previous client secret')
    })

    it('does not promise a clear when nothing is rotated', () => {
      expect(formatRotationPlan([], 'production', { secretName: 'web-client-secret', clientId: 'web-app' }))
        .toEqual(['Nothing to rotate in production.'])
    })
  })
})

describe('confirmRotation', () => {
  /** A stand-in for the terminal: says whether it is one, and answers the question. */
  function io(interactive: boolean, answer = ''): ConfirmIO & { asked: string[] } {
    const asked: string[] = []
    return {
      asked,
      isInteractive: () => interactive,
      ask: async (question) => {
        asked.push(question)
        return answer
      },
    }
  }

  describe('with --yes', () => {
    it('goes ahead without asking, in a terminal', async () => {
      const terminal = io(true, 'n')
      expect(await confirmRotation(2, 'production', { yes: true }, terminal)).toBe('confirmed')
      expect(terminal.asked).toEqual([])
    })

    it('goes ahead without asking, where nobody can be asked', async () => {
      const pipe = io(false)
      expect(await confirmRotation(2, 'production', { yes: true }, pipe)).toBe('confirmed')
      expect(pipe.asked).toEqual([])
    })

    it('goes ahead with nothing to rotate', async () => {
      expect(await confirmRotation(0, 'production', { yes: true }, io(false))).toBe('confirmed')
    })
  })

  describe('not in a terminal, without --yes', () => {
    it('needs --yes, and asks nothing', async () => {
      const pipe = io(false, 'y')
      expect(await confirmRotation(2, 'production', {}, pipe)).toBe('needs-yes')
      expect(pipe.asked).toEqual([])
    })

    it('needs --yes even with nothing to rotate, so a scheduled command fails on its first run', async () => {
      expect(await confirmRotation(0, 'production', { yes: false }, io(false))).toBe('needs-yes')
    })
  })

  describe('in a terminal, without --yes', () => {
    it('asks how many items to rotate in which environment, defaulting to no', async () => {
      const terminal = io(true, 'y')
      await confirmRotation(3, 'staging', {}, terminal)
      expect(terminal.asked).toEqual(['Rotate 3 item(s) in staging? [y/N] '])
    })

    it.each(['y', 'Y', ' y ', 'y\n'])('goes ahead on %j', async (answer) => {
      expect(await confirmRotation(1, 'production', {}, io(true, answer))).toBe('confirmed')
    })

    // '' is Enter alone, and also the end of the input (Ctrl-D, Ctrl-C).
    it.each(['', 'n', 'N', 'no', 'yes', 'yy', 'y?', '1', 'true'])('does not go ahead on %j', async (answer) => {
      expect(await confirmRotation(1, 'production', {}, io(true, answer))).toBe('declined')
    })

    it('has nothing to ask when there is nothing to rotate', async () => {
      const terminal = io(true, 'n')
      expect(await confirmRotation(0, 'production', {}, terminal)).toBe('confirmed')
      expect(terminal.asked).toEqual([])
    })
  })
})

describe('askOnTerminal', () => {
  // Streams stand in for the terminal: keys are written to `input`, and what
  // the user would see is collected from `output`.
  function terminal() {
    const input = new PassThrough()
    const output = new PassThrough()
    let shown = ''
    output.on('data', (chunk) => { shown += chunk })
    return { input, output, shown: () => shown }
  }

  const QUESTION = 'Rotate 2 item(s) in production? [y/N] '

  it('shows the question and resolves with the line typed in answer', async () => {
    const { input, output, shown } = terminal()
    const answer = askOnTerminal(QUESTION, input, output)
    input.write('y\r')
    expect(await answer).toBe('y')
    expect(shown()).toContain(QUESTION)
  })

  it('resolves with what was typed, whatever it is: the caller decides', async () => {
    const { input, output } = terminal()
    const answer = askOnTerminal(QUESTION, input, output)
    input.write('no\r')
    expect(await answer).toBe('no')
  })

  it('resolves with an empty answer on Enter alone', async () => {
    const { input, output } = terminal()
    const answer = askOnTerminal(QUESTION, input, output)
    input.write('\r')
    expect(await answer).toBe('')
  })

  it.each([
    ['Ctrl-C', '\x03'],
    ['Ctrl-D', '\x04'],
  ])('resolves with an empty answer on %s, and ends the line of the question', async (_key, code) => {
    const { input, output, shown } = terminal()
    const answer = askOnTerminal(QUESTION, input, output)
    input.write(code)
    expect(await answer).toBe('')
    expect(shown().endsWith('\n')).toBe(true)
  })

  it('resolves with an empty answer when the input ends', async () => {
    const { input, output } = terminal()
    const answer = askOnTerminal(QUESTION, input, output)
    input.end()
    expect(await answer).toBe('')
  })

  it('makes a no of each way to leave without answering', async () => {
    for (const leave of ['\x03', '\x04', '\r']) {
      const { input, output } = terminal()
      const io: ConfirmIO = {
        isInteractive: () => true,
        ask: (question) => {
          const answer = askOnTerminal(question, input, output)
          input.write(leave)
          return answer
        },
      }
      expect(await confirmRotation(2, 'production', {}, io)).toBe('declined')
    }
  })

  it('makes a yes of y typed at the question', async () => {
    const { input, output, shown } = terminal()
    const io: ConfirmIO = {
      isInteractive: () => true,
      ask: (question) => {
        const answer = askOnTerminal(question, input, output)
        input.write('y\r')
        return answer
      },
    }
    expect(await confirmRotation(2, 'production', {}, io)).toBe('confirmed')
    expect(shown()).toContain(QUESTION)
  })
})

describe('confirmationRefusal', () => {
  it('names --yes where nobody could be asked', () => {
    const message = confirmationRefusal('needs-yes')
    expect(message).toContain('--yes')
    expect(message).toContain('not a terminal')
    expect(message).toContain('nothing was rotated')
  })

  it('says nothing was rotated after a no', () => {
    expect(confirmationRefusal('declined')).toBe('Not confirmed: nothing was rotated.')
  })
})
