import { homedir } from 'node:os';
import { join } from 'node:path';

/** The console's own directory. Everything it writes is under it, except its hooks block in an agent's settings. */
export function fleetHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_FLEET_HOME || join(homedir(), '.agent-fleet');
}

export const databasePath = (home: string): string => join(home, 'fleet.db');
export const tokenPath = (home: string): string => join(home, 'token');
export const hookTokenPath = (home: string): string => join(home, 'hook-token');
export const configPath = (home: string): string => join(home, 'config.json');
/** What `fleet statusline` saves. */
export const rateLimitsPath = (home: string): string => join(home, 'rate-limits.json');
export const endpointPath = (home: string): string => join(home, 'daemon.json');

/** Claude Code's config directory, as Claude Code itself finds it. */
export const claudeConfigDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
