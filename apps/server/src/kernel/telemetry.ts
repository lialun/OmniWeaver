import { randomUUID } from 'node:crypto';

export type ExecutionKind = 'action' | 'cron' | 'event' | 'webhook' | 'daemon';

export type ExecutionLogEntry = {
  id: string;
  time: string;
  appId: string;
  kind: ExecutionKind;
  target: string;
  status: 'ok' | 'error';
  durationMs: number;
  traceId: string | null;
  error: string | null;
  logs: string[];
  outputSummary: Record<string, unknown> | null;
};

export type ExecutionLogInput = {
  appId: string;
  kind: ExecutionKind;
  target: string;
  status: 'ok' | 'error';
  durationMs: number;
  traceId?: string | null;
  error?: string | null;
  logs?: string[];
  output?: unknown;
  outputSummary?: Record<string, unknown> | null;
};

export type TelemetryQuery = {
  appId?: string;
  kind?: ExecutionKind;
  target?: string;
  status?: 'ok' | 'error';
  traceId?: string;
  sinceMinutes?: number;
  limit?: number;
};

const MAX_LOG_LINES = 50;
const MAX_LOG_LINE_LEN = 800;
const MAX_ERROR_LEN = 500;
const MAX_SUMMARY_STR_LEN = 240;

const SAFE_SUMMARY_KEYS = new Set([
  'ok',
  'status',
  'valid',
  'refreshed',
  'recoveredFromNonValid',
  'transient',
  'invalid',
  'supported',
  'cached',
  'skipped',
  'checkedCount',
  'fetched',
  'inserted',
  'updated',
  'skippedExisting',
  'enrichErrors',
  'count',
  'deleted',
  'revision',
  'recordId',
  'runId',
  'ticketId',
  'error',
  'message',
]);

const FORBIDDEN_SUMMARY_KEYS = new Set([
  'cookie',
  'cookies',
  'browser_cookies',
  'credentials',
  'token',
  'access_token',
  'refresh_token',
  'secret',
  'password',
  'ciphertext',
  'html',
  'htmlSnippet',
  'text',
]);

const AUTH_HEADER_RE = /(authorization\s*:\s*(?:bearer|basic)\s+)[^\s'",;]+/gi;
const BEARER_TOKEN_RE = /(bearer\s+)[a-z0-9._~+/=-]{8,}/gi;
const COOKIE_HEADER_RE = /((?:set-)?cookie\s*:\s*)[^\r\n]+/gi;
const SENSITIVE_KV_RE =
  /\b(wr_skey|wr_rt|auth_token|ct0|sessionid|session_id|access_token|refresh_token|api_key|apikey|secret|password|passwd|x-api-key|token)\s*([=:])\s*["']?([^\s"',;&}{]{4,})["']?/gi;

export function redactSensitiveText(text: string, extraSecrets?: string[]): string {
  let out = String(text ?? '');
  if (!out) return out;
  if (extraSecrets?.length) {
    for (const raw of extraSecrets) {
      const secret = raw?.trim();
      if (!secret || secret.length < 6) continue;
      if (out.includes(secret)) {
        out = out.split(secret).join('<REDACTED>');
      }
    }
  }
  out = out.replace(AUTH_HEADER_RE, '$1<REDACTED>');
  out = out.replace(BEARER_TOKEN_RE, '$1<REDACTED>');
  out = out.replace(COOKIE_HEADER_RE, '$1<REDACTED>');
  out = out.replace(SENSITIVE_KV_RE, '$1$2<REDACTED>');
  return out;
}

export function summarizeOutput(
  output: unknown,
  redact: (s: string) => string = (s) => redactSensitiveText(s),
): Record<string, unknown> | null {
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    return null;
  }
  const src = output as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  for (const key of SAFE_SUMMARY_KEYS) {
    if (!(key in src) || FORBIDDEN_SUMMARY_KEYS.has(key)) continue;
    const val = src[key];
    if (val === undefined) continue;
    if (val === null || typeof val === 'boolean' || typeof val === 'number') {
      summary[key] = val;
    } else if (typeof val === 'string') {
      summary[key] = redact(val).slice(0, MAX_SUMMARY_STR_LEN);
    }
  }
  if (Array.isArray(src.items)) {
    summary.itemsCount = src.items.length;
  }
  return Object.keys(summary).length > 0 ? summary : null;
}

export function createTelemetryService(options?: {
  maxEntries?: number;
  secretValues?: string[];
}) {
  const maxEntries = Math.max(100, Math.trunc(options?.maxEntries ?? 2000));
  const extraSecrets = (options?.secretValues ?? [])
    .map((s) => s?.trim())
    .filter((s): s is string => Boolean(s && s.length >= 6));
  const ring: ExecutionLogEntry[] = [];

  const redact = (text: string): string => redactSensitiveText(text, extraSecrets);

  return {
    redact,

    record(input: ExecutionLogInput): ExecutionLogEntry {
      const sanitizedLogs = (input.logs ?? [])
        .slice(0, MAX_LOG_LINES)
        .map((line) => redact(String(line ?? '')).slice(0, MAX_LOG_LINE_LEN));
      const sanitizedError =
        input.error !== undefined && input.error !== null && String(input.error).length > 0
          ? redact(String(input.error)).slice(0, MAX_ERROR_LEN)
          : null;
      const summary =
        input.outputSummary !== undefined
          ? input.outputSummary
          : summarizeOutput(input.output, redact);

      const entry: ExecutionLogEntry = {
        id: randomUUID(),
        time: new Date().toISOString(),
        appId: input.appId,
        kind: input.kind,
        target: input.target,
        status: input.status,
        durationMs: Math.max(0, Math.round(Number(input.durationMs) || 0)),
        traceId: input.traceId ?? null,
        error: sanitizedError,
        logs: sanitizedLogs,
        outputSummary: summary,
      };
      ring.push(entry);
      if (ring.length > maxEntries) {
        ring.splice(0, ring.length - maxEntries);
      }
      return entry;
    },

    query(filter: TelemetryQuery = {}): { totalBuffered: number; items: ExecutionLogEntry[] } {
      const limit = Math.min(200, Math.max(1, Math.trunc(Number(filter.limit ?? 50) || 50)));
      const needle = filter.target?.trim().toLowerCase() || '';
      const sinceMs =
        typeof filter.sinceMinutes === 'number' && Number.isFinite(filter.sinceMinutes) && filter.sinceMinutes > 0
          ? Date.now() - filter.sinceMinutes * 60_000
          : null;
      const items: ExecutionLogEntry[] = [];
      for (let i = ring.length - 1; i >= 0 && items.length < limit; i -= 1) {
        const entry = ring[i]!;
        if (filter.appId && entry.appId !== filter.appId) continue;
        if (filter.kind && entry.kind !== filter.kind) continue;
        if (filter.status && entry.status !== filter.status) continue;
        if (filter.traceId && entry.traceId !== filter.traceId) continue;
        if (needle && !entry.target.toLowerCase().includes(needle)) continue;
        if (sinceMs !== null && new Date(entry.time).getTime() < sinceMs) continue;
        items.push(entry);
      }
      return { totalBuffered: ring.length, items };
    },
  };
}

export type TelemetryService = ReturnType<typeof createTelemetryService>;
