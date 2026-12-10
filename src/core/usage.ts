import type { BurnRate } from '../model.ts';
import type { Store } from '../store/store.ts';

const minute = 60_000;
export const burnMinutes = 30;

/** The start of the local day `days` days before the one `now` is in. */
export function dayStart(now: number, days = 0): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - days); // by the calendar: a day can have 23 or 25 hours
  return date.getTime();
}

/** Tokens per minute over the last `burnMinutes`, over all sessions. */
export function burnRate(store: Store, now: number): BurnRate {
  const rate = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const sum of store.usage('session', { from: now - burnMinutes * minute, to: now + 1 })) {
    for (const key of Object.keys(rate) as (keyof typeof rate)[]) rate[key] += sum[key] / burnMinutes;
  }
  return { minutes: burnMinutes, ...rate };
}
