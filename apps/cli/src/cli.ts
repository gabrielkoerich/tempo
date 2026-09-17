import type { Command } from 'commander'

export type CommandModule = (program: Command) => Command

// Commands register themselves, so adding one touches its own file and the
// index that lists it, never a switch statement
export class CLI {
  constructor(private readonly program: Command) {}

  register(commands: CommandModule | readonly CommandModule[]): void {
    for (const command of Array.isArray(commands) ? commands : [commands]) {
      command(this.program)
    }
  }

  async run(argv: string[]): Promise<void> {
    await this.program.parseAsync(argv)
  }
}
