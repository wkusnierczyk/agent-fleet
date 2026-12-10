import { realpathSync } from 'node:fs';
import { sep } from 'node:path';
import type { Correlator } from '../core/correlator.ts';
import { Limits } from '../core/limits.ts';
import type { AccountAdapter, ProviderAdapter, ProviderContext } from '../core/provider.ts';
import type { Account, AccountSource } from '../model.ts';
import type { Store } from '../store/store.ts';

export interface OpenAccount {
  account: Account;
  adapter: AccountAdapter;
  limits: Limits;
}

export interface AccountsOptions {
  store: Store;
  correlator: Correlator;
  providers: ReadonlyMap<string, ProviderAdapter>;
  context: Omit<ProviderContext, 'store' | 'correlator'>;
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** The accounts whose sessions are followed. Each is a directory, and what is found in it is its own. */
export class Accounts {
  readonly #options: AccountsOptions;
  readonly #open = new Map<number, OpenAccount>();
  #started = false;

  constructor(options: AccountsOptions) {
    this.#options = options;
    for (const account of options.store.accounts()) this.#openOne(account);
  }

  all(): OpenAccount[] {
    return [...this.#open.values()];
  }

  /** Adds an account and starts to follow it. */
  add(source: AccountSource & { name: string; plan: string | null }, now: number): Account {
    const id = this.#options.store.addAccount({ ...source, createdAt: now });
    const account = { id, ...source, createdAt: now };
    const opened = this.#openOne(account);
    if (this.#started) {
      opened?.adapter.start();
      opened?.limits.poll(now).catch((error) => this.#options.context.log(`limits not read: ${error}`));
    }
    return account;
  }

  /** Stops following an account. Its sessions and their usage stay, and belong to none. */
  async remove(id: number): Promise<void> {
    const opened = this.#open.get(id);
    this.#open.delete(id);
    await opened?.adapter.stop();
    this.#options.store.removeAccount(id);
  }

  start(): void {
    this.#started = true;
    for (const { adapter } of this.all()) adapter.start();
  }

  async stop(): Promise<void> {
    await Promise.all(this.all().map(({ adapter }) => adapter.stop()));
  }

  /** The account a session belongs to: the one it was seen on, or the only one it can be. */
  of(sessionId: string): OpenAccount | undefined {
    const session = this.#options.store.session(sessionId);
    if (!session) return undefined;
    if (session.account !== null) return this.#open.get(session.account);
    const possible = this.all().filter(({ account }) => account.provider === session.provider);
    return possible.length === 1 ? possible[0] : undefined;
  }

  /** The account whose directory a file is in. */
  holding(provider: string, path: string | null | undefined): number | null {
    if (!path) return null;
    const inside = this.all()
      .filter(({ account }) => account.provider === provider)
      .flatMap(({ account }) =>
        [account.directory, real(account.directory)].map((at) => ({ id: account.id, at })),
      )
      .filter(({ at }) => path.startsWith(at + sep));
    return inside.sort((a, b) => b.at.length - a.at.length)[0]?.id ?? null;
  }

  #openOne(account: Account): OpenAccount | undefined {
    const { store, correlator, providers, context } = this.#options;
    const provider = providers.get(account.provider);
    if (!provider) {
      context.log(`account ${account.name}: no such provider: ${account.provider}`);
      return undefined;
    }
    const adapter = provider.open(account, {
      ...context,
      store,
      correlator: correlator.forAccount(account.id),
    });
    const opened = { account, adapter, limits: new Limits(store, account, adapter.limits) };
    this.#open.set(account.id, opened);
    return opened;
  }
}
