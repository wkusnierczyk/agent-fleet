import { execFile } from 'node:child_process';

export interface RunResult {
  /** Null when the command could not be started, or did not end in time. */
  code: number | null;
  out: string;
  err: string;
}

/** Runs a command with exactly these arguments; no shell reads them. */
export type Run = (command: string, args: readonly string[], input?: string) => Promise<RunResult>;

export const run: Run = (command, args, input) =>
  new Promise((resolve) => {
    // Dates and messages in one known form. `ps` tells times in the zone of the moment, which changes
    // on a journey, while a running Node keeps to the one it started in.
    const env = { ...process.env, LC_ALL: 'C', ...(command === 'ps' && { TZ: 'UTC0' }) };
    const child = execFile(command, args, { env, timeout: 10_000 }, (error, out, err) => {
      const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
      resolve({ code, out, err });
    });
    child.stdin?.on('error', () => {}); // it may end without reading
    child.stdin?.end(input);
  });
