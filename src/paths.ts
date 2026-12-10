import { homedir } from 'node:os';
import { join } from 'node:path';

/** The console's own directory. Everything it writes is under it, except its hooks block in an agent's settings. */
export function fleetHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_FLEET_HOME || join(homedir(), '.agent-fleet');
}

export const databasePath = (home: string): string => join(home, 'fleet.db');
export const tokenPath = (home: string): string => join(home, 'token');
export const hookTokenPath = (home: string): string => join(home, 'hook-token');
/** Signs in browsers on other machines, and opens nothing on this one. */
export const remoteTokenPath = (home: string): string => join(home, 'remote-token');
export const configPath = (home: string): string => join(home, 'config.json');
export const endpointPath = (home: string): string => join(home, 'daemon.json');
