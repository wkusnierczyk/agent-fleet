import type { AddressInfo } from 'node:net';
import { type ServerType, serve } from '@hono/node-server';
import type { RemoteAccess } from './access.ts';
import type { createApp } from './app.ts';

export interface Tailnet {
  /** This machine's address in it; null when it has none. */
  find: () => string | null;
  includes: (address: string | undefined) => boolean;
}

export interface RemoteListenerOptions {
  app: ReturnType<typeof createApp>;
  access: RemoteAccess;
  port: number;
  /** Whether the user turned it on. */
  wanted: () => boolean;
  tailnet: Tailnet;
  log: (message: string) => void;
}

/**
 * The daemon's second listener, on the machine's Tailscale address and no other. It follows the setting
 * and the address: both can change while the daemon runs, and Tailscale may start after it.
 */
export class RemoteListener {
  readonly #options: RemoteListenerOptions;
  #open: { server: ServerType; address: string } | null = null;
  #fault: string | null = null;

  constructor(options: RemoteListenerOptions) {
    this.#options = options;
  }

  async check(): Promise<void> {
    const { wanted, tailnet, log } = this.#options;
    const address = wanted() ? tailnet.find() : null;
    if (this.#open?.address === (address ?? undefined)) return;
    await this.close();
    if (address === null) return;
    try {
      await this.#listen(address);
      this.#fault = null;
    } catch (error) {
      const fault = `not served to other machines: ${(error as Error).message}`;
      if (fault !== this.#fault) log(fault); // it is tried again and again, and told once
      this.#fault = fault;
    }
  }

  async #listen(address: string): Promise<void> {
    const { app, access, port, tailnet, log } = this.#options;
    if (!tailnet.includes(address)) throw new Error(`${address} is not a Tailscale address`);
    const server = serve({ fetch: app.fetch, port, hostname: address });
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    access.origin = `http://${address}:${(server.address() as AddressInfo).port}`;
    this.#open = { server, address };
    log(`listening for your tailnet on ${access.origin}`);
  }

  async close(): Promise<void> {
    const open = this.#open;
    this.#open = null;
    this.#options.access.origin = null;
    if (!open) return;
    await new Promise((resolve) => {
      open.server.close(resolve);
      if ('closeAllConnections' in open.server) open.server.closeAllConnections();
    });
  }
}
