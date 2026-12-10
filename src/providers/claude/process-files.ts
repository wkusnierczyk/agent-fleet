import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LiveStatus } from '../../control/plan.ts';
import { processExists, type SignalSink } from '../../core/correlator.ts';
import type { Signal } from '../../core/session-state.ts';

/** With the running sessions listed, one that is not listed and says nothing for this long is over. */
const unlistedMs = 10 * 60 * 1000;

interface Entry {
  pid: number;
  sessionId: string;
  cwd: string | null;
  status: string | null;
  waitingFor: string | null;
  statusAt: number;
  remoteUrl: string | null;
  /** When the process started. Tells it from another that has its number after a crash. */
  startedAt: number | null;
}

/** Such as `Wed Dec  9 23:16:45 2026`, in UTC. In another form it tells nothing. */
function processStart(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\w{3} \w{3} +\d{1,2} \d\d:\d\d:\d\d \d{4}$/.test(value)) return null;
  const at = Date.parse(`${value} UTC`);
  return Number.isNaN(at) ? null : at;
}

function readEntry(path: string): Entry | null {
  try {
    const file = JSON.parse(readFileSync(path, 'utf8'));
    const {
      pid,
      sessionId,
      cwd,
      status,
      waitingFor,
      statusUpdatedAt,
      updatedAt,
      startedAt,
      bridgeSessionId,
      procStart,
    } = file;
    const statusAt = statusUpdatedAt ?? updatedAt ?? startedAt;
    if (!Number.isSafeInteger(pid) || typeof sessionId !== 'string' || typeof statusAt !== 'number')
      return null;
    const text = (value: unknown) => (typeof value === 'string' ? value : null);
    const remote = /^session_[A-Za-z0-9]+$/.test(bridgeSessionId) ? bridgeSessionId : null;
    return {
      ...{ pid, sessionId, statusAt },
      ...{ cwd: text(cwd), status: text(status), waitingFor: text(waitingFor) },
      startedAt: processStart(procStart),
      remoteUrl: remote && `https://claude.ai/code/${remote}`,
    };
  } catch {
    return null;
  }
}

/**
 * The files Claude Code keeps per running process, `<config>/sessions/<pid>.json`: which session the
 * process holds, and whether it is busy. They tie a session started before the hooks were installed to
 * its process, and show a permission prompt being answered, which no hook does. The format is not
 * documented: what is missing or unfamiliar is passed over. The other files there are Claude Code's
 * own keys and are never opened.
 */
export class ProcessFiles {
  readonly #directory: string;
  readonly #correlator: SignalSink;
  readonly #exists: (pid: number) => boolean;
  readonly #last = new Map<number, Entry>();

  constructor(directory: string, correlator: SignalSink, exists: (pid: number) => boolean = processExists) {
    this.#directory = directory;
    this.#correlator = correlator;
    this.#exists = exists;
  }

  /**
   * What the session's process says of itself this moment; null when it has no file, or says something
   * unfamiliar. Reports it like any other poll.
   */
  readonly live = (sessionId: string): LiveStatus | null => {
    this.poll();
    const entry = [...this.#last.values()].find((each) => each.sessionId === sessionId);
    return entry?.status === 'busy' || entry?.status === 'idle' || entry?.status === 'waiting'
      ? entry.status
      : null;
  };

  /** Reads the files and reports what changed since the last time. */
  poll(): void {
    let names: string[];
    try {
      names = readdirSync(this.#directory).filter((name) => /^\d+\.json$/.test(name));
    } catch {
      return;
    }
    const listed = new Set<number>();
    for (const name of names) {
      const entry = readEntry(join(this.#directory, name));
      if (!entry || !this.#exists(entry.pid)) continue;
      listed.add(entry.pid);
      const last = this.#last.get(entry.pid);
      this.#last.set(entry.pid, entry);
      const same = last?.sessionId === entry.sessionId;
      const unchanged = last?.status === entry.status && last.statusAt === entry.statusAt;
      if (same && unchanged && last.remoteUrl === entry.remoteUrl) continue;
      this.#correlator.signal({
        sessionId: entry.sessionId,
        provider: 'claude',
        at: entry.statusAt,
        pid: entry.pid,
        pidStartedAt: entry.startedAt,
        cwd: entry.cwd,
        remoteUrl: entry.remoteUrl,
        ...this.#classify(entry, same ? last : undefined),
      });
    }
    for (const pid of this.#last.keys()) if (!listed.has(pid)) this.#last.delete(pid);
    if (listed.size > 0) this.#correlator.silentMs = unlistedMs;
  }

  #classify(entry: Entry, last: Entry | undefined): Pick<Signal, 'kind' | 'reason'> {
    switch (entry.status) {
      case 'busy':
        // Seen to wait, and busy again: the question was answered.
        return { kind: last?.status === 'waiting' ? 'prompted' : 'busy' };
      case 'idle':
        return { kind: 'resting' };
      case 'waiting':
        return {
          kind: 'waiting',
          reason: /permission|approv/i.test(entry.waitingFor ?? '') ? 'permission_prompt' : 'question',
        };
      default:
        return { kind: 'note' };
    }
  }
}
