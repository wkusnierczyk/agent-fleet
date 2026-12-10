import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { configPath } from './paths.ts';
import { providerSettings } from './providers/settings.ts';

/** The user's settings. Every one has a default, and the file holds only what was changed. */
export const settings = {
  'notify.waiting': {
    schema: z.boolean(),
    default: true as boolean,
    description: 'show a notification when a session starts to wait for you',
  },
  'notify.limit-percent': {
    schema: z.number().min(0).max(100),
    default: 80 as number,
    description:
      'show a notification when this much of a plan’s window is used, once per window; 0 for never',
  },
  'remote.listen': {
    schema: z.boolean(),
    default: false as boolean,
    description:
      'also serve the console on this machine’s Tailscale address, for your phone; read-only. Open it with: fleet open --remote',
  },
  'remote.control': {
    schema: z.boolean(),
    default: false as boolean,
    description: 'let those pages also act on sessions and change projects, and not only show them',
  },
  ...providerSettings,
} as const;

export type SettingName = keyof typeof settings;
export type Config = { [Name in SettingName]: z.infer<(typeof settings)[Name]['schema']> };

export const settingNames = Object.keys(settings) as SettingName[];
export const isSettingName = (name: string): name is SettingName => Object.hasOwn(settings, name);

function stored(home: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(configPath(home), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const value: unknown = JSON.parse(text);
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** Reads the settings. One that is missing or makes no sense has its default. */
export function readConfig(home: string): Config {
  let values: Record<string, unknown> = {};
  try {
    values = stored(home);
  } catch {
    // Not JSON: the defaults, which are the careful choice.
  }
  return Object.fromEntries(
    settingNames.map((name) => {
      const result = settings[name].schema.safeParse(values[name]);
      return [name, result.success ? result.data : settings[name].default];
    }),
  ) as Config;
}

/** Changes a setting from what was typed: `true`, `80`, or plain text. */
export function writeSetting(home: string, name: SettingName, typed: string): void {
  let value: unknown = typed;
  try {
    value = JSON.parse(typed);
  } catch {}
  const result = settings[name].schema.safeParse(value);
  if (!result.success) throw new Error(`${name}: ${z.prettifyError(result.error)}`);
  const path = configPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.new`, `${JSON.stringify({ ...stored(home), [name]: result.data }, null, 2)}\n`, {
    mode: 0o600,
  });
  renameSync(`${path}.new`, path);
}
