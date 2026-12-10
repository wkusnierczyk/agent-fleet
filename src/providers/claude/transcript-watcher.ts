import { type FSWatcher, watch } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { SignalSink } from '../../core/correlator.ts';
import { tailLines } from '../../daemon/tail.ts';
import type { Store } from '../../store/store.ts';
import { parserVersion, readTranscriptLine, transcriptOwner } from './transcript.ts';

export interface TranscriptWatcherOptions {
  store: Store;
  correlator: SignalSink;
  /** A Claude config directory's `projects`. */
  root: string;
  log?: (message: string) => void;
  /** Transcripts last written before this age are history nobody asks for. */
  maxAgeMs?: number;
  /** How often the directory is walked for what the file system's notices missed. */
  rescanMs?: number;
}

const day = 24 * 60 * 60 * 1000;

/** Follows every transcript under a directory, reading each from where it was left. Never writes there. */
export class TranscriptWatcher {
  readonly #options: Required<TranscriptWatcherOptions>;
  readonly #pending = new Set<string>();
  /** Size and time of each file when last read, to pass over the ones that did not change. */
  readonly #seen = new Map<string, string>();
  #reading: Promise<void> | null = null;
  #watcher: FSWatcher | null = null;
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;

  constructor(options: TranscriptWatcherOptions) {
    this.#options = { log: () => {}, maxAgeMs: 30 * day, rescanMs: 5000, ...options };
  }

  /** Starts to follow the directory. Reading what is there goes on in the background. */
  start(): void {
    this.#watch();
    const rescan = async () => {
      await this.scan();
      if (!this.#stopped) this.#timer = setTimeout(rescan, this.#options.rescanMs);
    };
    void rescan();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#watcher?.close();
    if (this.#timer) clearTimeout(this.#timer);
    await this.#reading;
  }

  #watch(): void {
    if (this.#watcher || this.#stopped) return;
    try {
      this.#watcher = watch(this.#options.root, { recursive: true, persistent: false }, (_, name) => {
        if (name?.endsWith('.jsonl')) this.#add(join(this.#options.root, name));
      });
      this.#watcher.on('error', () => {
        this.#watcher?.close();
        this.#watcher = null;
      });
    } catch {
      // The directory is not there yet; the next scan tries again.
    }
  }

  /** Walks the directory and reads what changed; resolves when it has been read. */
  async scan(): Promise<void> {
    this.#watch();
    const { root, maxAgeMs } = this.#options;
    let names: string[];
    try {
      names = await readdir(root, { recursive: true });
    } catch {
      return;
    }
    const files: { path: string; born: number }[] = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const path = join(root, name);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile() || Date.now() - info.mtimeMs > maxAgeMs) continue;
      if (this.#seen.get(path) === `${info.size}:${info.mtimeMs}`) continue;
      files.push({ path, born: info.birthtimeMs });
    }
    // The oldest first: a request that a fork repeats stays with the session that made it.
    files.sort((a, b) => a.born - b.born);
    for (const { path } of files) this.#pending.add(path);
    await this.#read();
  }

  #add(path: string): void {
    this.#pending.add(path);
    void this.#read();
  }

  #read(): Promise<void> {
    this.#reading ??= this.#readPending().finally(() => {
      this.#reading = null;
    });
    return this.#reading;
  }

  async #readPending(): Promise<void> {
    for (const path of this.#pending) {
      if (this.#stopped) return;
      this.#pending.delete(path);
      try {
        await this.#readFile(path);
      } catch (error) {
        this.#options.log(`transcript not read: ${path}: ${error}`);
      }
    }
  }

  async #readFile(path: string): Promise<void> {
    const { store, correlator, root } = this.#options;
    const owner = transcriptOwner(relative(root, path));
    if (!owner) return;
    const info = await stat(path).catch(() => null);
    if (!info) return;
    const known = store.transcriptPosition(path);
    await tailLines(path, known?.parser === parserVersion ? known : null, (lines, position) => {
      store.transaction(() => {
        for (const line of lines) {
          const entry = readTranscriptLine(line, owner);
          if (!entry) continue;
          const transcriptPath = owner.agentId ? null : path;
          if (entry.signal) correlator.signal({ ...entry.signal, transcriptPath });
          // A file can begin with a line that only links to something.
          else if (!store.session(owner.sessionId)) continue;
          if (entry.usage) store.recordUsage(entry.usage);
          for (const finding of entry.findings) store.addFinding(owner.sessionId, finding);
        }
        store.setTranscriptPosition({ path, parser: parserVersion, ...position });
      });
    });
    this.#seen.set(path, `${info.size}:${info.mtimeMs}`);
  }
}
