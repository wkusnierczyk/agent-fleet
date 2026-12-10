import { act, cleanup } from '@testing-library/react';
import { afterEach, onTestFinished, vi } from 'vitest';
import { type ProjectCard, type SessionSummary, type Topic, topics } from '../../src/model.ts';

afterEach(cleanup);

export const now = Date.now();
const minute = 60_000;
export const ago = (minutes: number): number => now - minutes * minute;

const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export const summary = (over: Partial<SessionSummary> = {}): SessionSummary => ({
  ...{
    id: 's1',
    provider: 'claude',
    account: null,
    state: 'working',
    stateAt: ago(1),
    waitingFor: null,
    waitingAgentId: null,
  },
  ...{ cwd: '/Users/me/dev/app', startCwd: null, workspace: null, branch: 'main', transcriptPath: null },
  ...{
    model: 'claude-opus-5-5',
    permissionMode: null,
    pid: 1,
    pidStartedAt: null,
    tty: null,
    surface: null,
    pane: null,
    managed: false,
    remoteUrl: null,
    startedAt: ago(60),
  },
  ...{ lastActivityAt: ago(1), endedAt: null, endReason: null, projectId: null, tokens },
  ...over,
});

export const card = (over: Partial<ProjectCard> = {}): ProjectCard => ({
  ...{ id: 1, name: 'App', status: 'planned', setStatus: 'planned', notes: '', createdAt: 0, repos: [] },
  ...{ issueLabel: null, issueMilestone: null, hint: null, sessions: [], lastActivityAt: null, today: null },
  ...{
    openIssues: 0,
    openPrs: 0,
    checks: { passing: 0, failing: 0, pending: 0 },
    workError: null,
    resumable: 0,
  },
  ...over,
});

/** A stand-in for the daemon: answers by path, and a stream the test speaks through. */
export function fakeDaemon(answers: Record<string, unknown>) {
  const streams = new Set<FakeEventSource>();
  const requests: { method: string; path: string; body: unknown }[] = [];
  const daemon = { answers, requests, status: 200, down: false };

  class FakeEventSource extends EventTarget {
    onerror: (() => void) | null = null;

    constructor() {
      super();
      streams.add(this);
      queueMicrotask(() => {
        if (daemon.down || daemon.status !== 200) this.onerror?.();
        else this.say(topics);
      });
    }

    say(changed: readonly Topic[]): void {
      this.dispatchEvent(new MessageEvent('change', { data: JSON.stringify(changed) }));
    }

    close(): void {
      streams.delete(this);
    }
  }

  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (daemon.down) throw new TypeError('fetch failed');
    const path = url.replace(/^\/api/, '');
    const { method = 'GET', body } = init;
    if (method !== 'GET') requests.push({ method, path, body: body && JSON.parse(String(body)) });
    if (daemon.status !== 200) return Response.json({ error: 'unauthorised' }, { status: daemon.status });
    const answer = daemon.answers[method === 'GET' ? path : `${method} ${path}`];
    if (answer instanceof Response) return answer.clone();
    return Response.json(answer ?? (method === 'GET' ? [] : {}));
  });
  onTestFinished(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.location.hash = '';
  });

  return Object.assign(daemon, {
    say: (...changed: Topic[]) => act(async () => streams.forEach((stream) => void stream.say(changed))),
    cut: () => act(async () => streams.forEach((stream) => void stream.onerror?.())),
  });
}
