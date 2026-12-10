import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { LimitsProvider } from '../../core/limits.ts';
import type { LimitReading } from '../../model.ts';
import { readRolloutLimits, rolloutOwner } from './rollout.ts';

const tailBytes = 512 * 1024;
/** A short session may have had no reply; then the one before it is looked at. */
const filesTried = 5;

async function tail(path: string): Promise<string[]> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, tailBytes));
    await file.read(buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8').split('\n');
  } finally {
    await file.close();
  }
}

/** The sub-directories or files of a directory, the latest first; their names are dates and times. */
const latest = async (path: string): Promise<string[]> =>
  (await readdir(path).catch(() => []))
    .sort()
    .reverse()
    .map((name) => join(path, name));

async function* rollouts(root: string): AsyncGenerator<string> {
  for (const year of await latest(root)) {
    for (const month of await latest(year)) {
      for (const day of await latest(month)) yield* (await latest(day)).filter((path) => rolloutOwner(path));
    }
  }
}

/** Codex writes the plan's limits into a session with each reply, so nothing has to be asked. */
export class RolloutLimits implements LimitsProvider {
  readonly source = 'last Codex reply';
  readonly #root: string;
  #seen: { key: string; reading: LimitReading | null } | null = null;

  constructor(root: string) {
    this.#root = root;
  }

  readonly read = async (): Promise<LimitReading | null> => {
    const files: { path: string; changed: number }[] = [];
    for await (const path of rollouts(this.#root)) {
      const info = await stat(path).catch(() => null);
      if (info) files.push({ path, changed: info.mtimeMs });
      if (files.length === filesTried * 4) break;
    }
    // One begun earlier can have had the last reply.
    files.sort((a, b) => b.changed - a.changed);
    const key = files.map(({ path, changed }) => `${path}:${changed}`).join('\n');
    if (this.#seen?.key === key) return this.#seen.reading;
    let reading: LimitReading | null = null;
    for (const { path } of files.slice(0, filesTried)) {
      reading = readRolloutLimits(await tail(path).catch(() => []));
      if (reading) break;
    }
    this.#seen = { key, reading };
    return reading;
  };
}
