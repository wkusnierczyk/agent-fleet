import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const usual = (): string => join(homedir(), '.claude');

/** Claude Code's config directory, as Claude Code itself finds it. */
export const claudeConfigDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CLAUDE_CONFIG_DIR || usual();

/** Whether a directory is the one Claude Code uses when told nothing. */
export const isUsualDirectory = (directory: string): boolean => resolve(directory) === usual();

/** The variables that make Claude Code use a config directory; none for its usual one. */
export const directoryEnv = (directory: string): Record<string, string> =>
  isUsualDirectory(directory) ? {} : { CLAUDE_CONFIG_DIR: directory };

/** Where `fleet statusline` saves the plan's limits of a config directory's account. */
export function rateLimitsPath(home: string, directory: string): string {
  let place = resolve(directory);
  try {
    place = realpathSync(place); // the status line may know it by another name
  } catch {}
  const which = createHash('sha256').update(place).digest('hex').slice(0, 12);
  return join(home, 'rate-limits', `${which}.json`);
}
