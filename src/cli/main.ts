#!/usr/bin/env node
import { CliError } from './client.ts';
import { createProgram } from './program.ts';

try {
  await createProgram().parseAsync();
} catch (error) {
  // What the user can act on is the message; a stack is for a fault of the program's own.
  console.error(
    error instanceof CliError || !process.env.AGENT_FLEET_DEBUG
      ? `fleet: ${(error as Error).message}`
      : error,
  );
  process.exitCode = 1;
}
