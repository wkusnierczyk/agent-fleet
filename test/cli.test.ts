import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const manifest = JSON.parse(readFileSync('package.json', 'utf8'));

// Runs the built command: `npm run check` builds before it tests.
test('fleet --version prints the package version', () => {
  const printed = execFileSync('dist/cli/main.js', ['--version'], { encoding: 'utf8' });
  expect(printed.trim()).toBe(manifest.version);
});
