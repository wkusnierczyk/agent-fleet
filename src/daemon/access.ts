import { createHmac, randomBytes } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import { Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { authorised, sameSecret } from './token.ts';

const cookieName = 'agent_fleet';
const codeLifeMs = 60_000;
const cookieLifeS = 30 * 24 * 60 * 60;

/** The names the daemon may be called by. Any other `Host` is a web page pointing its own name at loopback. */
const hostNames = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Who may call the daemon.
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
  readonly #cookie: string;
  readonly #now: () => number;
  readonly #codes = new Map<string, number>();

  constructor(token: string, hookToken: string, now: () => number) {
    this.#token = token;
    this.#hookToken = hookToken;
    this.#now = now;
    // Follows from the token, so a browser stays signed in when the daemon restarts.
    this.#cookie = createHmac('sha256', token).update('browser').digest('base64url');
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
    if (!sameSecret(getCookie(c, cookieName) ?? '', this.#cookie))
      return c.json({ error: 'unauthorised' }, 401);
    const site = c.req.header('sec-fetch-site');
    const origin = c.req.header('origin');
    const own = site === 'same-origin' || (site === undefined && origin === url.origin);
    if (!own || (origin !== undefined && origin !== url.origin)) {
      return c.json({ error: 'not from the console’s own pages' }, 403);
    }
    return next();
  };

  routes(): Hono {
    const app = new Hono();

    app.post('/api/login', (c) => {
      const code = randomBytes(24).toString('base64url');
      this.#codes.set(code, this.#now() + codeLifeMs);
      return c.json({ path: `/login?code=${code}` });
    });

    app.get('/login', (c) => {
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
    });

    return app;
  }
}
