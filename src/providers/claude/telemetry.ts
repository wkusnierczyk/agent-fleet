import type { UsageSample } from '../../model.ts';

type Json = Record<string, unknown>;
const list = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter((item): item is Json => typeof item === 'object' && item !== null) : [];

/** An OTLP attribute's value. JSON exporters write a 64-bit integer as a number or as a string. */
function scalar(value: unknown): string | number | null {
  const { stringValue, intValue, doubleValue } = (value ?? {}) as Json;
  if (typeof stringValue === 'string') return stringValue;
  const number = intValue ?? doubleValue;
  return number !== undefined && number !== null && Number.isFinite(Number(number)) ? Number(number) : null;
}

/**
 * The API requests in an OTLP/HTTP JSON export of Claude Code's log events. Everything else in it is
 * dropped here: the other events, the account's identity on every record, and prompt or reply text,
 * should their logging ever be turned on.
 * https://code.claude.com/docs/en/monitoring-usage
 */
export function readApiRequests(body: unknown): UsageSample[] {
  const records = list((body as Json | null)?.resourceLogs)
    .flatMap((resource) => list(resource.scopeLogs))
    .flatMap((scope) => list(scope.logRecords));
  return records.flatMap((record) => {
    const attributes = new Map(list(record.attributes).map(({ key, value }) => [key, scalar(value)]));
    const text = (key: string) => {
      const value = attributes.get(key);
      return typeof value === 'string' && value !== '' ? value : null;
    };
    const count = (key: string) => Math.max(0, Math.round(Number(attributes.get(key) ?? 0))) || 0;
    const sessionId = text('session.id');
    const requestId = text('request_id') ?? text('client_request_id');
    const at = Date.parse(text('event.timestamp') ?? '') || Math.round(Number(record.timeUnixNano) / 1e6);
    if (text('event.name') !== 'api_request' || !sessionId || !requestId || !at) return [];
    const cost = attributes.get('cost_usd');
    return [
      {
        sessionId,
        requestId,
        at,
        model: text('model'),
        agentId: null,
        input: count('input_tokens'),
        output: count('output_tokens'),
        cacheRead: count('cache_read_tokens'),
        cacheWrite: count('cache_creation_tokens'),
        cost: typeof cost === 'number' && cost >= 0 ? cost : null,
      },
    ];
  });
}
