import { statSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import type { ProviderAdapter } from '../../core/provider.ts';
import type { AccountInfo } from '../../model.ts';
import type { Accounts } from '../accounts.ts';
import { idOf, readBody, refuse } from './body.ts';

const newAccount = z.strictObject({
  name: z.string().trim().min(1).max(60),
  provider: z.string(),
  directory: z
    .string()
    .refine(isAbsolute, 'has to be a whole path')
    .transform((path) => normalize(path).replace(/(.)\/$/, '$1')),
  plan: z.string().trim().min(1).max(60).nullable().default(null),
});

/** The accounts that are followed, and their limits. */
export function accountRoutes(
  accounts: Accounts,
  providers: ReadonlyMap<string, ProviderAdapter>,
  now: () => number,
): Hono {
  const app = new Hono();
  const list = () => accounts.all().map(({ account }) => account);

  app.get('/accounts', (c) =>
    c.json(
      accounts
        .all()
        .map(({ account, adapter }): AccountInfo => ({ ...account, launches: adapter.managed !== null })),
    ),
  );

  app.post('/accounts', async (c) => {
    const account = await readBody(c, newAccount);
    if (!providers.has(account.provider)) {
      throw refuse(
        400,
        `there is no provider ${account.provider}; there are: ${[...providers.keys()].join(', ')}`,
      );
    }
    if (!statSync(account.directory, { throwIfNoEntry: false })?.isDirectory()) {
      throw refuse(400, `${account.directory} is not a directory on this machine`);
    }
    const same = list().find(
      ({ name, provider, directory }) =>
        name.toLowerCase() === account.name.toLowerCase() ||
        (provider === account.provider && directory === account.directory),
    );
    if (same) throw refuse(409, `the account ${same.name} has that name or directory already`);
    return c.json(accounts.add(account, now()), 201);
  });

  app.delete('/accounts/:id', async (c) => {
    const id = idOf(c);
    if (!list().some((account) => account.id === id)) throw refuse(404, 'no such account');
    await accounts.remove(id);
    return c.body(null, 204);
  });

  app.get('/limits', (c) => c.json(accounts.all().map(({ limits }) => limits.status(now()))));

  return app;
}
