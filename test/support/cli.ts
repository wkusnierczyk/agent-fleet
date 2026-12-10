import { execFile } from 'node:child_process';

/** Runs the built command: `npm run check` builds before it tests. */
export const fleet = (home: string, ...args: string[]) =>
  new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const env = { ...process.env, AGENT_FLEET_HOME: home };
    execFile('dist/cli/main.js', args, { env }, (error, out, err) =>
      resolve({ code: Number(error?.code ?? 0), out, err }),
    );
  });
