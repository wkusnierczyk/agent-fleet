/** The kinds of record a client may hold a copy of. */
export const topics = ['sessions', 'projects', 'usage', 'limits', 'work'] as const;
export type Topic = (typeof topics)[number];

/**
 * Tells the clients which records changed, so that they ask for them again. Changes close together are
 * told once: a busy session makes many a second.
 */
export class Changes {
  readonly #listeners = new Set<(topics: Topic[]) => void>();
  readonly #touched = new Set<Topic>();
  readonly #delayMs: number;
  #timer: NodeJS.Timeout | null = null;

  constructor(delayMs = 200) {
    this.#delayMs = delayMs;
  }

  touch(topic: Topic): void {
    if (this.#listeners.size === 0) return;
    this.#touched.add(topic);
    this.#timer ??= setTimeout(() => {
      this.#timer = null;
      const changed = [...this.#touched];
      this.#touched.clear();
      for (const listener of this.#listeners) listener(changed);
    }, this.#delayMs);
  }

  /** Returns the function that ends the subscription. */
  subscribe(listener: (topics: Topic[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
