/**
 * Work done after a request is answered, in order of arrival. An agent waits for each hook's reply, so
 * the handlers only enqueue; a job that throws is reported and the rest go on.
 */
export class WorkQueue {
  readonly #onError: (error: unknown) => void;
  readonly #jobs: (() => void)[] = [];
  #idle: (() => void)[] = [];
  #scheduled = false;
  #holds = 0;

  constructor(onError: (error: unknown) => void) {
    this.#onError = onError;
  }

  add(job: () => void): void {
    this.#jobs.push(job);
    this.#schedule();
  }

  /** Runs nothing until the function it returns is called: a reply is on its way out. */
  hold(): () => void {
    this.#holds += 1;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#holds -= 1;
      this.#schedule();
    };
  }

  /** Resolves once every job added so far has run. */
  drained(): Promise<void> {
    if (this.#jobs.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idle.push(resolve));
  }

  #schedule(): void {
    if (this.#scheduled || this.#holds > 0 || this.#jobs.length === 0) return;
    this.#scheduled = true;
    // One job per turn of the event loop, so new requests are answered between jobs.
    setImmediate(() => {
      this.#scheduled = false;
      if (this.#holds > 0) return;
      try {
        this.#jobs[0]?.();
      } catch (error) {
        this.#onError(error);
      }
      this.#jobs.shift();
      if (this.#jobs.length > 0) this.#schedule();
      else for (const resolve of this.#idle.splice(0)) resolve();
    });
  }
}
