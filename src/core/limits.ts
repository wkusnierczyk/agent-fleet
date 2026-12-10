import type { Account, LimitReading, LimitStatus, LimitWindow } from '../model.ts';
import type { Store } from '../store/store.ts';

/**
 * Where an account's plan limits come from. A provider that cannot say returns null: the console then
 * shows the limit as unknown, and never an estimate.
 */
export interface LimitsProvider {
  /** Names the source, for the user. */
  readonly source: string;
  read(now: number): Promise<LimitReading | null>;
}

const hour = 60 * 60 * 1000;

/** The windows whose length is known by name. Any other is shown, but not set against usage. */
const windowLengths: Record<string, number> = { five_hour: 5 * hour, seven_day: 7 * 24 * hour };

/** Utilisation is projected from readings at most this old. */
const trendMs = 30 * 60 * 1000;
/** Readings closer together than this say nothing of a trend. */
const leastTrendMs = 2 * 60 * 1000;

/**
 * When a window will be used up if it goes on as in the last half hour; null when it is not rising,
 * or will start afresh before that.
 */
export function projectLimit(
  readings: { at: number; used: number }[],
  window: LimitWindow,
  now: number,
): number | null {
  if (window.used >= 100) return now;
  const recent = readings.filter(({ at }) => at >= now - trendMs && at <= now);
  const [first] = recent;
  const last = recent.at(-1);
  if (!first || !last || last.at - first.at < leastTrendMs || last.used <= first.used) return null;
  const rate = (last.used - first.used) / (last.at - first.at);
  const at = Math.round(last.at + (100 - last.used) / rate);
  return window.resetsAt !== null && at >= window.resetsAt ? null : at;
}

/** Asks the providers in turn and keeps what the freshest of them says. */
export class Limits {
  readonly #store: Store;
  readonly #account: Pick<Account, 'id' | 'name' | 'provider'>;
  readonly #providers: readonly LimitsProvider[];
  #latest: { reading: LimitReading; source: string } | null = null;

  constructor(
    store: Store,
    account: Pick<Account, 'id' | 'name' | 'provider'>,
    providers: readonly LimitsProvider[],
  ) {
    this.#store = store;
    this.#account = account;
    this.#providers = providers;
  }

  async poll(now: number): Promise<void> {
    const readings = await Promise.all(
      this.#providers.map(async ({ source, read }) => ({
        source,
        reading: await read(now).catch(() => null),
      })),
    );
    const known = readings.flatMap(({ source, reading }) => (reading ? [{ source, reading }] : []));
    known.sort((a, b) => b.reading.at - a.reading.at);
    this.#latest = known[0] ?? null;
    if (!this.#latest) return;
    const { at, windows } = this.#latest.reading;
    // The account can have been removed while its limits were on their way.
    if (!this.#store.accounts().some(({ id }) => id === this.#account.id)) return;
    for (const { name, used, resetsAt } of windows) {
      this.#store.addLimitReading({ account: this.#account.id, window: name, at, used, resetsAt });
    }
  }

  status(now: number): LimitStatus {
    const { reading, source } = this.#latest ?? {};
    const { id, name, provider } = this.#account;
    // Once a window has started afresh, what was read of it is of the past.
    const windows = (reading?.windows ?? []).filter(({ resetsAt }) => resetsAt === null || resetsAt > now);
    return {
      account: { id, name },
      provider,
      source: source ?? null,
      readAt: reading?.at ?? null,
      windows: windows.map((window) => {
        const history = this.#store.limitReadings(id, window, now - trendMs);
        const length = windowLengths[window.name];
        const from = length && window.resetsAt ? window.resetsAt - length : null;
        return {
          ...window,
          projectedAt: projectLimit(history, window, now),
          from,
          usage: from === null ? [] : this.#store.usage('project', { from, accountId: id }),
        };
      }),
    };
  }
}
