import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Topic } from '../../src/model.ts';

/** An answer of the daemon's that is not a success. */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Calls the daemon. The browser adds the cookie, and the header that shows the request is the page's own. */
export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const reply = await fetch(`/api${path}`, {
    method,
    ...(body !== undefined && {
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
  });
  if (!reply.ok) {
    const { error } = (await reply.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(reply.status, error ?? `The daemon answered ${reply.status}.`);
  }
  return (reply.status === 204 ? undefined : await reply.json()) as T;
}

export type Connection = 'connecting' | 'live' | 'lost' | 'signed out';

/** The daemon says it is alive every 10 s. Hearing nothing for this long, the page takes it as gone. */
const silenceMs = 25_000;
const retryMs = 2000;

/**
 * The one stream of changes the page listens to. It opens with the first listener, opens again when
 * it is cut, and then names every kind of record, so that everything on show is asked for again.
 */
class Live {
  connection: Connection = 'connecting';
  readonly #onChange = new Set<(topics: Topic[]) => void>();
  readonly #onConnection = new Set<() => void>();
  #source: EventSource | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;

  readonly subscribe = (listener: (topics: Topic[]) => void): (() => void) => {
    this.#onChange.add(listener);
    if (!this.#source && this.#onChange.size === 1) this.#open();
    return () => {
      this.#onChange.delete(listener);
      if (this.#onChange.size === 0) this.#close();
    };
  };

  readonly watchConnection = (listener: () => void): (() => void) => {
    this.#onConnection.add(listener);
    return () => this.#onConnection.delete(listener);
  };

  #set(connection: Connection): void {
    if (this.connection === connection) return;
    this.connection = connection;
    for (const listener of this.#onConnection) listener();
  }

  #close(): void {
    clearTimeout(this.#timer);
    this.#source?.close();
    this.#source = null;
  }

  #open(): void {
    this.#close();
    const source = new EventSource('/api/events');
    this.#source = source;
    const heard = () => {
      this.#set('live');
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.#lose(), silenceMs);
    };
    source.addEventListener('alive', heard);
    source.addEventListener('change', (event) => {
      heard();
      const topics = JSON.parse((event as MessageEvent<string>).data) as Topic[];
      for (const listener of this.#onChange) listener(topics);
    });
    source.onerror = () => this.#lose();
  }

  /** The stream is cut and does not say why; a plain request does. */
  #lose(): void {
    this.#close();
    void this.#check();
  }

  async #check(): Promise<void> {
    let next = () => this.#open();
    try {
      await api('/health');
      this.#set('connecting');
    } catch (error) {
      const signedOut = error instanceof ApiError && (error.status === 401 || error.status === 403);
      this.#set(signedOut ? 'signed out' : 'lost');
      next = () => void this.#check();
    }
    this.#timer = setTimeout(() => this.#onChange.size > 0 && next(), retryMs);
  }
}

export const live = new Live();

export const useConnection = (): Connection =>
  useSyncExternalStore(live.watchConnection, () => live.connection);

/** At most this often is the same thing asked for again: a busy session changes many times a second. */
const leastMs = 1000;

export interface Resource<T> {
  /** The last answer, kept while a newer one is on its way and while the daemon is gone. */
  data: T | undefined;
  error: string | null;
  reload: () => void;
}

/** What the daemon answers on `path`, asked for again whenever one of `topics` changes. */
export function useResource<T>(path: string, topics: readonly Topic[]): Resource<T> {
  const [state, setState] = useState<{ path: string; data?: T; error: string | null }>({ path, error: null });
  const wanted = useRef(topics);
  wanted.current = topics;
  const loader = useRef<() => void>(() => {});

  useEffect(() => {
    let current = true;
    let running = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (running || timer !== undefined) {
        again = true;
        return;
      }
      running = true;
      again = false;
      try {
        const data = await api<T>(path);
        if (current) setState({ path, data, error: null });
      } catch (error) {
        // No answer at all shows in the connection; the last data stays.
        const message = error instanceof ApiError ? error.message : null;
        if (current) setState((last) => ({ ...(last.path === path ? last : { path }), error: message }));
      }
      running = false;
      if (!current) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (again) void load();
      }, leastMs);
    };
    loader.current = () => {
      clearTimeout(timer);
      timer = undefined;
      void load();
    };
    void load();
    const unsubscribe = live.subscribe((changed) => {
      if (changed.some((topic) => wanted.current.includes(topic))) void load();
    });
    return () => {
      current = false;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [path]);

  const reload = useCallback(() => loader.current(), []);
  const own = state.path === path;
  return { data: own ? state.data : undefined, error: own ? state.error : null, reload };
}

/** The time, for ages on show; it moves every few seconds. */
export function useNow(everyMs = 5000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}
