import { createHmac, randomBytes } from 'node:crypto';
import type { HttpBindings } from '@hono/node-server';
import type { Context, MiddlewareHandler } from 'hono';
import { Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { authorised, sameSecret } from './token.ts';

const cookieName = 'agent_fleet';
const codeLifeMs = 60_000;
const cookieLifeS = 30 * 24 * 60 * 60;

/** The names the daemon may be called by. Any other `Host` is a web page pointing its own name at loopback. */
const hostNames = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Signs browsers in with a link that works once, and knows them by a cookie afterwards. */
class BrowserSignIn {
  readonly #cookie: string;
  readonly #now: () => number;
  readonly #codes = new Map<string, number>();

  constructor(token: string, now: () => number) {
    // Follows from the token, so a browser stays signed in when the daemon restarts.
    this.#cookie = createHmac('sha256', token).update('browser').digest('base64url');
    this.#now = now;
  }

  link(): string {
    const code = randomBytes(24).toString('base64url');
    this.#codes.set(code, this.#now() + codeLifeMs);
    return `/login?code=${code}`;
  }

  signIn(c: Context): Response {
    const code = c.req.query('code') ?? '';
    const until = this.#codes.get(code);
    this.#codes.delete(code);
    for (const [old, end] of this.#codes) if (end < this.#now()) this.#codes.delete(old);
    if (until === undefined || until < this.#now()) {
      return c.text('This link was used or is too old. Run `fleet open` again.', 403);
    }
    setCookie(c, cookieName, this.#cookie, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      maxAge: cookieLifeS,
    });
    return c.redirect('/');
  }

  /**
   * Why a request may not use the API; null when it may. Browsers say where a request comes from with
   * `Sec-Fetch-Site`, but only to an origin they trust, which plain HTTP to another machine is not.
   * There a read can come without a word on it. `untrusted` lets that pass: a page from elsewhere
   * cannot read the answer, does not get the cookie sent along, and a read changes nothing.
   */
  refuses(c: Context, url: URL, untrusted = false): { status: 401 | 403; error: string } | null {
    if (!sameSecret(getCookie(c, cookieName) ?? '', this.#cookie))
      return { status: 401, error: 'unauthorised' };
    const site = c.req.header('sec-fetch-site');
    const origin = c.req.header('origin');
    const read = c.req.method === 'GET' || c.req.method === 'HEAD';
    if (untrusted && read && site === undefined && origin === undefined) return null;
    const own = site === 'same-origin' || (site === undefined && origin === url.origin);
    const foreign = origin !== undefined && origin !== url.origin;
    return own && !foreign ? null : { status: 403, error: 'not from the console’s own pages' };
  }
}

/**
 * Who may call the daemon on this machine.
 *
 * - Agents, with the hook token: only to send hook events and telemetry.
 * - The command, with the API token.
 * - The browser, with a cookie. `fleet open` gets a code that works once and for a minute, and opens
 *   `/login?code=…`, which trades it for the cookie; the token itself never shows in a URL or in the
 *   process list. Browsers send a cookie to every port of a host, and treat all of them as one site, so
 *   a page served on another port must not be able to use it: with the cookie, a request has to come
 *   from the daemon's own pages.
 */
export class Access {
  readonly #token: string;
  readonly #hookToken: string;
  readonly #browser: BrowserSignIn;
  readonly #remote: RemoteAccess;

  constructor(token: string, hookToken: string, now: () => number, remote: RemoteAccess) {
    this.#token = token;
    this.#hookToken = hookToken;
    this.#browser = new BrowserSignIn(token, now);
    this.#remote = remote;
  }

  readonly guard: MiddlewareHandler = async (c, next) => {
    const url = new URL(c.req.url);
    if (!hostNames.has(url.hostname)) return c.json({ error: 'unknown host' }, 403);
    const path = c.req.path;
    const header = c.req.header('authorization');
    if (path.startsWith('/hooks/') || path.startsWith('/otlp/')) {
      return authorised(header, this.#hookToken) ? next() : c.json({ error: 'unauthorised' }, 401);
    }
    if (!path.startsWith('/api/')) return next(); // the pages, which hold no data
    if (header !== undefined) {
      return authorised(header, this.#token) ? next() : c.json({ error: 'unauthorised' }, 401);
    }
    const refused = this.#browser.refuses(c, url);
    return refused ? c.json({ error: refused.error }, refused.status) : next();
  };

  routes(): Hono {
    const app = new Hono();

    // Only from this machine: a page elsewhere cannot make links for others.
    app.post('/api/login', async (c) => {
      const body = (await c.req.json().catch(() => null)) as { remote?: unknown } | null;
      if (body?.remote !== true) return c.json({ path: this.#browser.link() });
      const url = this.#remote.link();
      return url ? c.json({ url }) : c.json({ error: this.#remote.whyNot() }, 409);
    });

    app.get('/login', (c) => this.#browser.signIn(c));

    return app;
  }
}

/**
 * Who may call the daemon from another machine: a browser that was signed in with a link made on this
 * one, over Tailscale, and only to look, unless the user lets it do more. Hooks, telemetry and the
 * command have no business here, and neither have their tokens.
 */
export class RemoteAccess {
  readonly #browser: BrowserSignIn;
  readonly #options: RemoteOptions;
  /** Where the daemon listens for other machines, as `http://100.101.102.103:4711`; null while it does not. */
  origin: string | null = null;

  constructor(token: string, now: () => number, options: RemoteOptions) {
    this.#browser = new BrowserSignIn(token, now);
    this.#options = options;
  }

  /** A link that signs a browser on another machine in. Null while there is nowhere for it to go. */
  link(): string | null {
    return this.origin && this.origin + this.#browser.link();
  }

  whyNot(): string {
    return this.#options.enabled()
      ? 'this machine has no Tailscale address'
      : 'turn it on first: fleet config remote.listen true';
  }

  readonly guard: MiddlewareHandler<{ Bindings: HttpBindings }> = async (c, next) => {
    const url = new URL(c.req.url);
    if (!this.#options.enabled() || url.origin !== this.origin) return c.json({ error: 'unknown host' }, 403);
    if (!this.#options.knows(c.env.incoming.socket.remoteAddress))
      return c.json({ error: 'not from the tailnet' }, 403);
    const { path, method } = c.req;
    if (path === '/login' && method === 'GET') return this.#browser.signIn(c);
    if (path.startsWith('/hooks/') || path.startsWith('/otlp/')) return c.json({ error: 'not here' }, 403);
    const reading = method === 'GET' || method === 'HEAD';
    if (!path.startsWith('/api/')) return reading ? next() : c.json({ error: 'not here' }, 403);
    const refused = this.#browser.refuses(c, url, true);
    if (refused) return c.json({ error: refused.error }, refused.status);
    if (reading) return next();
    if (!this.#options.controls()) {
      return c.json(
        { error: 'this page can only look; to let it do more: fleet config remote.control true' },
        403,
      );
    }
    // To start sessions, to follow other directories and to sign others in takes being here.
    if (/^\/api\/(?:launch|accounts|login)(?:\/|$)/.test(path)) {
      return c.json({ error: 'only on the machine itself' }, 403);
    }
    return next();
  };
}

export interface RemoteOptions {
  enabled: () => boolean;
  /** Whether pages may do more than look. */
  controls: () => boolean;
  /** Whether an address belongs to the tailnet. */
  knows: (address: string | undefined) => boolean;
}
