import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { type Daemon, type DaemonOptions, startDaemon } from '../../src/daemon/daemon.ts';
import { claudeProvider } from '../../src/providers/claude/adapter.ts';
import type { StartQuery } from '../../src/providers/claude/managed.ts';

export function temporaryDirectory(name = 'fleet-'): string {
  const path = mkdtempSync(join(tmpdir(), name));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

export interface TestOptions extends Partial<DaemonOptions> {
  /** A Claude config directory to follow, as the daemon's one account. */
  claudeDir?: string;
  /** Stands in for the Agent SDK. */
  startQuery?: StartQuery;
}

/** The daemon's options for a test: one Claude account, or none. */
export function testOptions({ claudeDir, startQuery, ...options }: TestOptions): DaemonOptions {
  const home = options.home ?? temporaryDirectory();
  const directory = claudeDir ?? (startQuery && temporaryDirectory());
  return {
    port: 0,
    providers: [claudeProvider(startQuery && { start: startQuery })],
    accounts: directory ? [{ provider: 'claude', directory }] : [],
    ...options,
    home,
  };
}

/** A daemon on a free port and a home of its own, stopped when the test ends. */
export async function testDaemon(options: TestOptions = {}): Promise<Daemon> {
  const daemon = await startDaemon(testOptions(options));
  onTestFinished(() => daemon.stop());
  return daemon;
}

export const post = (
  daemon: Daemon,
  path: string,
  body: unknown,
  token: string | null = path.startsWith('/hooks/') ? daemon.hookToken : daemon.token,
) =>
  fetch(daemon.url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

/** A hook event in Claude Code's shape. */
export const hook = (name: string, over: Record<string, unknown> = {}) => ({
  hook_event_name: name,
  session_id: 's1',
  transcript_path: '/t/s1.jsonl',
  cwd: '/work/app',
  permission_mode: 'default',
  ...over,
});

/** A request to the API, with the token. */
export const call = (daemon: Daemon, method: string, path: string, body?: unknown) =>
  fetch(daemon.url + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.token}` },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
