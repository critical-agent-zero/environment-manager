import { Command, Help, type ParseOptionsResult } from 'commander'

/**
 * The command line as commander 11 parsed and printed it, on commander 15.
 *
 * Between 11 and 15 commander changed three things this CLI's users can see.
 * Each is put back here, so that the upgrade changes no output and no exit
 * code; src/cli-compat.test.ts pins all three.
 *
 * 1. Excess command-arguments (13). An argument more than a command declares
 *    became an error. This CLI keeps them, as commander 11 did, with
 *    `allowExcessArguments()` on the program, which every command it creates
 *    inherits. That is also what makes `environment-manager <unknown>` and
 *    `environment-manager help <command>` print the program's help and exit
 *    0: the program has an action, so commander gives it no `help` command,
 *    and both reach that action with excess arguments.
 *
 * 2. Negative numbers (14). An argument such as `-1` became a
 *    command-argument of a command that has no subcommands. Commander 11
 *    refused it as an unknown option, and so does this class.
 *
 * 3. Help wrapping (13). Commander 11 wrapped help text one column short of
 *    the width it was given: 79 columns when not printing to a terminal.
 *    `LegacyWidthHelp` wraps where it did.
 */
export class LegacyCommand extends Command {
  override createCommand(name?: string): LegacyCommand {
    return new LegacyCommand(name)
  }

  override createHelp(): Help {
    return Object.assign(new LegacyWidthHelp(), this.configureHelp())
  }

  /**
   * Commander 15 takes `-1` for a command-argument unless a command in the
   * chain has a digit for a short option (`-0` to `-9`). For the time it
   * parses, this command has such an option, which matches no argument: an
   * argument like `-1` is then an unknown option, as in commander 11, and
   * `-0` to `-9` stay unknown options too.
   */
  override parseOptions(argv: string[]): ParseOptionsResult {
    const options = this.options as unknown as Array<{ short?: string; is(arg: string): boolean }>
    const marker = { short: '-0', long: undefined, is: () => false }
    options.push(marker)
    try {
      return super.parseOptions(argv)
    } finally {
      const index = options.indexOf(marker)
      if (index !== -1) options.splice(index, 1)
    }
  }
}

/**
 * Commander 11 wrapped help to lines of at most `width - 1` columns, and left
 * a text unwrapped when it had fewer than 40 columns for it; commander 15 uses
 * the whole width, and needs 40 columns once that one is taken off. One column
 * less, and a minimum of 39, wrap where commander 11 did, at any width.
 *
 * A terminal that reports 0 columns (a pseudo-terminal nobody sized, as in
 * some containers and CI runners) got 80 from commander 11, which read the
 * width with `||`; commander 15 reads it with `??`, keeps the 0 and wraps
 * nothing. `||` here puts back the 80.
 */
export class LegacyWidthHelp extends Help {
  constructor() {
    super()
    this.minWidthToWrap = 39
  }

  override prepareContext(contextOptions: { error?: boolean; helpWidth?: number; outputHasColors?: boolean }): void {
    super.prepareContext(contextOptions)
    this.helpWidth = (this.helpWidth || 80) - 1
  }
}
