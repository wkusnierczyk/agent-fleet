import { readFileSync } from 'node:fs';
import { readEndpoint } from '../daemon/daemon.ts';
import { tokenPath } from '../paths.ts';

/** An error whose message is all the user needs; the command prints it and exits with 1. */
export class CliError extends Error {}

const notRunning = 'The daemon is not running. Start it with: fleet daemon';

/** Calls the running daemon's API. */
export class Client {
  readonly url: string;
  readonly #token: string;

  constructor(home: string) {
    const endpoint = readEndpoint(home);
    if (!endpoint) throw new CliError(notRunning);
    this.url = endpoint.url;
    this.#token = readFileSync(tokenPath(home), 'utf8').trim();
  }

  async #call(method: string, path: string, body?: unknown): Promise<Response> {
    let reply: Response;
    try {
      reply = await fetch(this.url + path, {
        method,
        headers: { authorization: `Bearer ${this.#token}`, 'content-type': 'application/json' },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    } catch {
      throw new CliError(notRunning); // it left its address behind when it was killed
    }
    if (reply.ok) return reply;
    const text = await reply.text();
    let message = `The daemon answered ${reply.status}: ${text}`;
    try {
      message = JSON.parse(text).error ?? message;
    } catch {}
    throw new CliError(message);
  }

  async get<T>(path: string): Promise<T> {
    return (await (await this.#call('GET', path)).json()) as T;
  }

  async send<T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const reply = await this.#call(method, path, body);
    return (reply.status === 204 ? undefined : await reply.json()) as T;
  }
}
