import { readFileSync } from 'node:fs';

/** The package's version, from its own `package.json` (one level above both `src` and `dist`). */
export const version: string = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;
