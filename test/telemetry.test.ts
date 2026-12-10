import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { withHooks, withoutHooks } from '../src/providers/claude/hooks-install.ts';
import { readApiRequests } from '../src/providers/claude/telemetry.ts';
import { post, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { assistant, lines, write } from './support/transcript.ts';

/** A log record in the shape Claude Code 2.1.332 sends. */
function event(name: string, over: Record<string, string | number> = {}) {
  const attributes = {
    'user.email': 'SECRET@example.com',
    'session.id': 's1',
    'event.name': name,
    'event.timestamp': '2026-12-01T10:00:02.000Z',
    ...over,
  };
  return {
    timeUnixNano: '1796119202000000000',
    body: { stringValue: `claude_code.${name}` },
    attributes: Object.entries(attributes).map(([key, value]) => ({
      key,
      value:
        typeof value === 'string'
          ? { stringValue: value }
          : Number.isInteger(value)
            ? { intValue: value }
            : { doubleValue: value },
    })),
  };
}
const request = (over: Record<string, string | number> = {}) =>
  event('api_request', {
    model: 'claude-opus-5-5',
    request_id: 'req_1',
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: 30,
    cache_creation_tokens: 20,
    cost_usd: 0.0125,
    ...over,
  });
const payload = (...logRecords: object[]) => ({ resourceLogs: [{ scopeLogs: [{ logRecords }] }] });

describe('an export', () => {
  test('gives its API requests, and nothing of what else is in it', () => {
    const samples = readApiRequests(
      payload(
        event('user_prompt', { prompt: 'SECRET prompt', prompt_length: 13 }),
        request({ prompt: 'SECRET prompt', response: 'SECRET reply' }),
        event('assistant_response', { response: 'SECRET reply', request_id: 'req_1' }),
      ),
    );
    expect(samples).toEqual([
      {
        sessionId: 's1',
        requestId: 'req_1',
        at: Date.parse('2026-12-01T10:00:02.000Z'),
        model: 'claude-opus-5-5',
        agentId: null,
        input: 10,
        output: 5,
        cacheRead: 30,
        cacheWrite: 20,
        cost: 0.0125,
      },
    ]);
  });

  test('may write its integers as strings', () => {
    const record = request();
    for (const { value } of record.attributes) {
      if ('intValue' in value) Object.assign(value, { intValue: String(value.intValue) });
    }
    expect(readApiRequests(payload(record))[0]).toMatchObject({ input: 10, cacheRead: 30 });
  });

  test.each([null, [], {}, { resourceLogs: 3 }, payload({}), payload(event('api_request'))])(
    'in another shape gives nothing: %j',
    (body) => {
      expect(readApiRequests(body)).toEqual([]);
    },
  );
});

test.each([['telemetry first'], ['transcript first']])(
  'a request in telemetry and transcript counts once, with its cost: %s',
  async (order) => {
    const claudeDir = temporaryDirectory();
    const daemon = await testDaemon({ claudeDir });
    const tokens = () => daemon.store.sessions({ ended: true })[0]?.tokens;
    const expected = { input: 10, output: 5, cacheRead: 30, cacheWrite: 20 };
    const steps = [
      async () => {
        expect((await post(daemon, '/otlp/v1/logs', payload(request()), daemon.hookToken)).status).toBe(200);
        await daemon.settled();
      },
      async () => {
        const file = join(claudeDir, 'projects', '-work-app', 's1.jsonl');
        write(file, lines(assistant('2026-12-01T10:00:02.000Z')));
        await vi.waitFor(() => expect(daemon.store.transcriptPosition(file)).toBeDefined(), 8000);
      },
    ];
    if (order === 'transcript first') steps.reverse();
    for (const step of steps) {
      await step();
      expect(tokens()).toEqual(expected);
    }
    expect(daemon.store.db.prepare('SELECT cost FROM usage_samples').pluck().all()).toEqual([0.0125]);
  },
  12_000,
);

test('telemetry needs the hook token', async () => {
  const daemon = await testDaemon();
  expect((await post(daemon, '/otlp/v1/logs', payload(request()), 'wrong')).status).toBe(401);
  expect(daemon.store.sessions({ ended: true })).toEqual([]);
});

describe('the settings', () => {
  const target = {
    home: '/h/.agent-fleet',
    claudeDir: '/h/.claude',
    url: 'http://127.0.0.1:4711',
    hookToken: 'tok',
  };
  const env = (settings: Record<string, unknown>) => settings.env as Record<string, string>;

  test('send telemetry only when asked, go on until told not to, and come out clean', () => {
    const before = { env: { OTHER: '1' } };
    expect(Object.keys(env(withHooks(before, target)))).toEqual(['OTHER', 'AGENT_FLEET_HOOK_TOKEN']);
    const on = withHooks(before, { ...target, telemetry: true });
    expect(env(on)).toMatchObject({ CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_LOGS_EXPORTER: 'otlp' });
    expect(JSON.stringify(env(on))).not.toMatch(/LOG_USER_PROMPTS|LOG_TOOL|RAW_API/);
    expect(withHooks(on, target)).toEqual(on);
    expect(withHooks(on, { ...target, telemetry: false })).toEqual(withHooks(before, target));
    expect(withoutHooks(on)).toEqual(before);
  });

  test('that send it elsewhere are left alone', () => {
    const elsewhere = { env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example' } };
    expect(() => withHooks(elsewhere, { ...target, telemetry: true })).toThrow(/nothing was changed/);
    expect(withoutHooks(withHooks(elsewhere, target))).toEqual(elsewhere);
  });
});
