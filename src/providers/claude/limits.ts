import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LimitsProvider } from '../../core/limits.ts';
import type { LimitReading, LimitWindow } from '../../model.ts';
import { isUsualDirectory } from './directory.ts';

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null ? (value as Json) : null;
const percent = (value: unknown): number | null =>
  typeof value === 'number' && value >= 0 && value <= 1000 ? value : null;

/**
 * The windows in what Claude Code gives a status line as `rate_limits`, as saved with the time it was
 * seen: `{"five_hour": {"used_percentage": 23.5, "resets_at": 1738425600}, "seen_at": 1738420000}`.
 * https://code.claude.com/docs/en/statusline
 */
export function readRateLimits(value: unknown): LimitReading | null {
  const file = object(value);
  if (typeof file?.seen_at !== 'number') return null;
  const windows = Object.entries(file).flatMap(([name, window]): LimitWindow[] => {
    const used = percent(object(window)?.used_percentage);
    const resets = object(window)?.resets_at;
    return used === null
      ? []
      : [{ name, used, resetsAt: typeof resets === 'number' ? Math.round(resets * 1000) : null }];
  });
  return windows.length > 0 ? { at: Math.round(file.seen_at * 1000), windows } : null;
}

/**
 * Reads the limits a status line has saved. Nothing is asked of anyone: Claude Code hands them to the
 * status line after each reply. `fleet statusline` saves them, as does the workflow plugin's.
 */
export class StatusLineLimits implements LimitsProvider {
  readonly source = 'status line';
  readonly #paths: readonly string[];

  constructor(paths: readonly string[]) {
    this.#paths = paths;
  }

  readonly read = async (): Promise<LimitReading | null> => {
    const readings = await Promise.all(
      this.#paths.map(async (path) => {
        try {
          return readRateLimits(JSON.parse(await readFile(path, 'utf8')));
        } catch {
          return null;
        }
      }),
    );
    return readings.reduce(
      (best, reading) => (reading && reading.at > (best?.at ?? 0) ? reading : best),
      null,
    );
  };
}

const fromKeychain = (): Promise<string | null> =>
  new Promise((resolve) => {
    const args = ['find-generic-password', '-s', 'Claude Code-credentials', '-w'];
    execFile('security', args, { timeout: 10_000 }, (error, out) => resolve(error ? null : out));
  });

/**
 * The access token of Claude Code's own sign-in, read when it is needed and kept nowhere. The Keychain
 * entry is that of the usual directory. Another directory's sign-in is under a name that is not
 * documented, so without a file of its own it counts as unknown: never ask with somebody else's.
 */
export async function accessToken(
  claudeDir: string,
  now: number,
  keychain: () => Promise<string | null> = fromKeychain,
): Promise<string | null> {
  const text =
    (await readFile(join(claudeDir, '.credentials.json'), 'utf8').catch(() => null)) ??
    (isUsualDirectory(claudeDir) && process.platform === 'darwin' ? await keychain() : null);
  try {
    const { accessToken, expiresAt } = JSON.parse(text ?? '').claudeAiOauth;
    return typeof accessToken === 'string' && !(expiresAt < now) ? accessToken : null;
  } catch {
    return null;
  }
}

const endpoint = 'https://api.anthropic.com/api/oauth/usage';
const askEveryMs = 5 * 60 * 1000;

export interface EndpointOptions {
  claudeDir: string;
  /** Whether the user turned it on; looked at before each request. */
  enabled: () => boolean;
  fetch?: typeof globalThis.fetch;
  token?: (claudeDir: string, now: number) => Promise<string | null>;
}

/**
 * Asks Anthropic, at an address that is not documented and was never promised, so it is off until the
 * user turns it on. Whatever it answers that is not understood counts as no answer.
 */
export class EndpointLimits implements LimitsProvider {
  readonly source = 'Anthropic (undocumented)';
  readonly #options: Required<EndpointOptions>;
  #askedAt = Number.NEGATIVE_INFINITY;
  #latest: LimitReading | null = null;

  constructor(options: EndpointOptions) {
    this.#options = { fetch: globalThis.fetch, token: accessToken, ...options };
  }

  readonly read = async (now: number): Promise<LimitReading | null> => {
    if (!this.#options.enabled()) {
      this.#latest = null;
      return null;
    }
    if (now - this.#askedAt < askEveryMs) return this.#latest;
    this.#askedAt = now;
    this.#latest = await this.#ask(now).catch(() => null);
    return this.#latest;
  };

  async #ask(now: number): Promise<LimitReading | null> {
    const token = await this.#options.token(this.#options.claudeDir, now);
    if (!token) return null;
    const reply = await this.#options.fetch(endpoint, {
      headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!reply.ok) return null;
    const windows = Object.entries(object(await reply.json()) ?? {}).flatMap(
      ([name, value]): LimitWindow[] => {
        const used = percent(object(value)?.utilization);
        const resetsAt = Date.parse(String(object(value)?.resets_at));
        return used === null ? [] : [{ name, used, resetsAt: Number.isNaN(resetsAt) ? null : resetsAt }];
      },
    );
    return windows.length > 0 ? { at: now, windows } : null;
  }
}
