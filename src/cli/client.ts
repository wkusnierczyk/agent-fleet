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

  async get<T>(path: string): Promise<T> {
    let reply: Response;
    try {
      reply = await fetch(this.url + path, { headers: { authorization: `Bearer ${this.#token}` } });
    } catch {
      throw new CliError(notRunning); // it left its address behind when it was killed
    }
    if (!reply.ok) throw new CliError(`The daemon answered ${reply.status}: ${await reply.text()}`);
    return (await reply.json()) as T;
  }
}
