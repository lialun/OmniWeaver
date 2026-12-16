import type { Input as RetryFacts, Decision as RetryDecision } from '../policies/contracts/report-retry.ts';
import type { createSecretBox } from '../persistence/secrets.ts';
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { z } from 'zod';
import { compile, execute } from '@omniweaver/runtime';
import type { Capability } from '@omniweaver/runtime';
import {
  CollectionError,
  parseReport,
  reportParserContract,
} from '@omniweaver/collector-engine';
import type { CollectorEngine } from '@omniweaver/collector-engine';
import { jsonSchema } from '@omniweaver/collector-sdk/contracts';
import { MEDIA_STORAGE_LOW } from '@omniweaver/collector-sdk/host';
import type {
  JsonValue,
  ReportRequest,
  ReportResponse,
  CollectedItem,
} from '@omniweaver/collector-sdk/contracts';
import type { Database, SqlSession } from '../persistence/database.ts';
import type { LockManager } from '../persistence/locks.ts';

export const maxReportBodyBytes = 256 * 1024;
const maxReportAttempts = 8;
const dynamicReportTimeoutMs = 5000;
// A stopped receipt keeps its actual attempts. The non-null deadline is
// infinite until a manual retry reserves capacity and resets it.
const canRetry = `(attempts < ${maxReportAttempts} AND isfinite(next_attempt_at))`;
const activeReceipt = `(status IN ('pending','processing') OR (status='failed' AND ${canRetry}))`;
const maxReportHeaderBytes = 1024;
const maxReportParserHeaders = 8;
const contentTypeSchema = z.string().max(256);
const parserHeaderName = z
  .string()
  .toLowerCase()
  .regex(/^[a-z][a-z0-9-]{0,63}$/)
  .refine(
    (name) =>
      !/(?:^|-)(?:auth|authorization|cookie|credential|key|password|secret|session|signature|token)(?:-|$)/.test(
        name,
      ) && !name.startsWith('x-omniweaver-'),
    'Only non-credential report headers can be exposed to parsers',
  );
const endpointSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    description: z.string().max(4000),
    authMode: z.enum(['none', 'bearer', 'hmac-sha1']),
    code: z
      .string()
      .min(1)
      .max(64 * 1024),
    enabled: z.boolean(),
    mode: z.enum(['async', 'dynamic']),
    parserHeaders: z.array(parserHeaderName).max(maxReportParserHeaders),
  })
  .strict();
export const reportEndpointPatchSchema = endpointSchema.partial().extend({
  expectedRevision: z.number().int().min(1).max(2147483647).optional(),
});
export const reportRequestSampleSchema = z
  .object({
    rawText: z.string().max(maxReportBodyBytes).optional(),
    bodyBase64: z
      .base64()
      .max(Math.ceil(maxReportBodyBytes / 3) * 4)
      .optional(),
    method: z
      .string()
      .regex(/^[A-Z][A-Z0-9-]{0,23}$/)
      .optional(),
    queryString: z.string().max(8192).optional(),
    contentEncoding: z.string().max(256).optional(),
    contentType: contentTypeSchema.optional(),
    headers: z
      .record(parserHeaderName, z.string().max(maxReportHeaderBytes))
      .optional(),
  })
  .strict()
  .refine(
    ({ rawText, bodyBase64 }) =>
      rawText === undefined || bodyBase64 === undefined,
    'Provide rawText or bodyBase64, not both',
  );

type ReportRequestInput = {
  body: Buffer;
  method?: string;
  queryString?: string;
  contentType?: string;
  contentEncoding?: string;
  headers?: Record<string, string | string[] | undefined>;
};
type IncomingReport = ReportRequestInput & {
  authorization?: string;
  signature?: string;
  idempotencyKey?: string;
};
type ReceiptInput = { request: ReportRequest } | { body: JsonValue };

function storedInput(row: Record<string, unknown>): ReceiptInput {
  return row.request
    ? { request: row.request as ReportRequest }
    : { body: row.body as JsonValue };
}

function parserInput(input: ReceiptInput, strict = false) {
  if ('body' in input) return input;
  const { request } = input;
  if (request.bodyBase64 !== undefined || request.rawText === '')
    return { request, body: null };
  const decoded = request.rawText.replace(/^\uFEFF/, '');
  const mediaType = request.contentType?.split(';', 1)[0].trim().toLowerCase();
  if (
    mediaType &&
    mediaType !== 'application/json' &&
    !mediaType.endsWith('+json')
  )
    return { request, body: decoded };
  try {
    return { request, body: jsonSchema.parse(JSON.parse(decoded)) };
  } catch {
    if (strict) throw new CollectionError('INVALID_JSON');
    return { request, body: decoded };
  }
}

function captureRequest(
  input: ReportRequestInput,
  parserHeaders: string[],
  dynamic: boolean,
): ReportRequest {
  if (input.body.length > maxReportBodyBytes)
    throw new CollectionError('BODY_TOO_LARGE');
  const encoding = input.contentEncoding?.trim().toLowerCase();
  if (!dynamic && encoding && encoding !== 'identity')
    throw new CollectionError('REPORT_ENCODING_UNSUPPORTED');
  const contentType = input.contentType?.trim() || null;
  if (contentType && !contentTypeSchema.safeParse(contentType).success)
    throw new CollectionError('INVALID_REPORT_METADATA');
  let rawText = '';
  let bodyBase64: string | undefined;
  try {
    if (encoding && encoding !== 'identity') throw new Error();
    const decoded = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(input.body);
    if (decoded.includes('\0')) throw new Error();
    rawText = decoded;
  } catch {
    if (!dynamic) throw new CollectionError('INVALID_REPORT_TEXT');
    bodyBase64 = input.body.toString('base64');
  }
  const headers = Object.fromEntries(
    parserHeaders.flatMap((name) => {
      const header = input.headers?.[name];
      const value = Array.isArray(header) ? header.join(', ') : header;
      if (typeof value !== 'string') return [];
      if (
        Buffer.byteLength(value) > maxReportHeaderBytes ||
        /[\0\r\n]/.test(value)
      )
        throw new CollectionError('INVALID_REPORT_METADATA');
      return [[name, value]];
    }),
  );
  if ((input.queryString?.length ?? 0) > 8192 || (encoding?.length ?? 0) > 256)
    throw new CollectionError('INVALID_REPORT_METADATA');
  return {
    rawText,
    contentType,
    headers,
    method: input.method ?? 'POST',
    queryString: input.queryString ?? '',
    ...(encoding ? { contentEncoding: encoding } : {}),
    ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
  };
}
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const failureCode = (error: unknown, fallback: string) =>
  error instanceof CollectionError && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.code)
    ? error.code
    : fallback;
export interface ReportEndpoint {
  id: string;
  authMode: 'none' | 'bearer' | 'hmac-sha1';
  name: string;
  description: string;
  code: string;
  enabled: boolean;
  mode: 'async' | 'dynamic';
  revision: number;
  parserHeaders: string[];
  createdAt: string;
  updatedAt: string;
}
function endpoint(row: Record<string, unknown>): ReportEndpoint {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description),
    authMode: row.auth_mode as ReportEndpoint['authMode'],
    code: String(row.code),
    enabled: Boolean(row.enabled),
    mode: row.mode as ReportEndpoint['mode'],
    revision: Number(row.revision),
    parserHeaders: row.parser_headers as string[],
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}
export function createReportService(options: {
  enabled?: () => boolean;
  dispatchEnabled?: () => boolean;
  retryDelay?: (facts:RetryFacts,signal:AbortSignal)=>Promise<RetryDecision | undefined>;
  db: Database;
  engine: CollectorEngine;
  locks: LockManager;
  tokenBox: ReturnType<typeof createSecretBox>;
  execute?: typeof execute;
  /** Fresh bounded capabilities per parse. No credentials or host objects reach the parser. */
  capabilities?: (preview: boolean) => Promise<Record<string, Capability>>;
}) {
  const { db, engine, locks } = options;
  let processing: Promise<void> | undefined;
  let closing = false;
  let activeHandlers = 0;
  const lifetime = new AbortController();
  const intake = new Set<Promise<unknown>>();
  const rates = new Map<string, { minute: number; count: number }>();
  const get = async (id: string) => {
    const row = (
      await db.query('SELECT * FROM report_endpoints WHERE id=$1', [id])
    ).rows[0];
    return row ? endpoint(row) : undefined;
  };
  async function retainReceiptAssets(tx: SqlSession, normalized: string) {
    await tx.query(
      `DELETE FROM media_cleanup WHERE source_id IS NULL AND asset_id IN (
        SELECT value[1] FROM regexp_matches($1::text, '[0-9a-f]{64}', 'g') AS found(value)
      )`,
      [normalized],
    );
  }
  async function retireReceipts(tx: SqlSession, endpointId?: string) {
    await tx.query(
      `WITH retired AS (
        DELETE FROM report_receipts WHERE
          ($1::uuid IS NOT NULL AND endpoint_id=$1) OR
          ($1::uuid IS NULL AND (
            (status='succeeded' AND received_at < clock_timestamp()-interval '7 days') OR
            (status='failed' AND NOT ${canRetry} AND received_at < clock_timestamp()-interval '30 days')
          )) RETURNING normalized
      ) INSERT INTO media_cleanup(source_id,asset_id)
        SELECT NULL, found.value[1] FROM retired
        CROSS JOIN LATERAL regexp_matches(retired.normalized::text, '[0-9a-f]{64}', 'g') AS found(value)
        ON CONFLICT DO NOTHING`,
      [endpointId ?? null],
    );
  }

  async function enqueue(
    tx: SqlSession,
    endpointId: string,
    input: ReceiptInput,
    parserCode: string,
    receipt: {
      reprocessedFrom?: string;
      keyHash?: string;
      items?: CollectedItem[];
      response?: ReportResponse;
    } = {},
  ) {
    if (receipt.items?.length !== 0) await requireBacklogSpace(tx);
    const receiptId = randomUUID();
    await tx.query(
      `INSERT INTO report_receipts(id,endpoint_id,body,request,parser_code,reprocessed_from,idempotency_key_hash,normalized,response,status)
       VALUES($1,$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8::jsonb,$9::jsonb,$10)`,
      [
        receiptId,
        endpointId,
        'body' in input ? JSON.stringify(input.body) : null,
        'request' in input ? JSON.stringify(input.request) : null,
        parserCode,
        receipt.reprocessedFrom ?? null,
        receipt.keyHash ?? null,
        receipt.items ? JSON.stringify(receipt.items) : null,
        receipt.response ? JSON.stringify(receipt.response) : null,
        receipt.items?.length === 0 ? 'succeeded' : 'pending',
      ],
    );
    if (receipt.items) await retainReceiptAssets(tx, JSON.stringify(receipt.items));
    if (receipt.items?.length !== 0)
      await tx.query(
        `INSERT INTO report_deliveries(receipt_id,source_id,filter_code)
       SELECT $1,id,COALESCE(report->>'filterCode','') FROM sources
       WHERE enabled AND type='report' AND report_endpoint_id=$2`,
        [receiptId, endpointId],
      );
    return {
      receiptId,
      accepted: true as const,
      ...(receipt.response ? { response: receipt.response } : {}),
    };
  }
  async function requireBacklogSpace(tx: SqlSession) {
    // Different endpoints share this finite queue, including exhausted retries.
    await tx.query(
      "SELECT pg_advisory_xact_lock(hashtext('report-backlog-admission'))",
    );
    const result = await tx.query(
      `SELECT count(*) AS n FROM report_receipts WHERE ${activeReceipt}`,
    );
    if (Number(result.rows[0].n) >= 10000)
      throw new CollectionError('REPORT_BACKLOG_FULL');
  }

  async function priorReceipt(
    tx: SqlSession,
    id: string,
    keyHash: string | undefined,
    request: IncomingReport,
    dynamic: boolean,
    parserHeaders: string[],
  ) {
    if (!keyHash) return;
    const existing = (
      await tx.query(
        'SELECT id,request,response FROM report_receipts WHERE endpoint_id=$1 AND idempotency_key_hash=$2',
        [id, keyHash],
      )
    ).rows[0];
    if (!existing) return;
    const previous = existing.request as ReportRequest;
    const headerNames = [
      ...new Set([...Object.keys(previous.headers), ...parserHeaders]),
    ];
    const captured = captureRequest(
      request,
      headerNames,
      dynamic || previous.bodyBase64 !== undefined,
    );
    if (
      (previous.method ?? 'POST') !== captured.method ||
      (previous.queryString ?? '') !== captured.queryString ||
      previous.rawText !== captured.rawText ||
      previous.bodyBase64 !== captured.bodyBase64 ||
      (previous.contentEncoding ?? 'identity') !==
        (captured.contentEncoding ?? 'identity') ||
      previous.contentType !== captured.contentType ||
      headerNames.some(
        (name) => captured.headers[name] !== previous.headers[name],
      )
    )
      throw new CollectionError('REPORT_IDEMPOTENCY_CONFLICT');
    return {
      receiptId: String(existing.id),
      accepted: true as const,
      ...(existing.response
        ? { response: existing.response as ReportResponse }
        : {}),
    };
  }
  const accepting = () => !closing && options.enabled?.() !== false;
  const dispatching = () => accepting() && options.dispatchEnabled?.() !== false;
  async function tick() {
    if (!dispatching() || processing) return;
    processing = (async () => {
      for (let n = 0; n < 10 && dispatching(); n++) {
        const row = await db.transaction(async (tx) => {
          const candidate = (
            await tx.query(`SELECT id FROM report_receipts WHERE status IN ('pending','failed')
            AND attempts < ${maxReportAttempts} AND next_attempt_at <= clock_timestamp() ORDER BY received_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`)
          ).rows[0];
          if (!candidate || !dispatching()) return;
          return (
            await tx.query(
              `UPDATE report_receipts SET status='processing',attempts=attempts+1 WHERE id=$1 RETURNING *`,
              [candidate.id],
            )
          ).rows[0];
        });
        if (!row) break;
        let phase:RetryFacts['phase']='parse';
        let failed = false;
        let processingError: string | undefined;
        try {
          const items =
            row.normalized ??
            (
              await parseReport(
                String(row.parser_code),
                parserInput(storedInput(row)),
                options.execute,
                await options.capabilities?.(false),
              )
            ).items;
          if (!row.normalized) {
            const normalized = JSON.stringify(items);
            await db.transaction(async tx => {
              await tx.query('UPDATE report_receipts SET normalized=$2::jsonb WHERE id=$1', [row.id, normalized]);
              await retainReceiptAssets(tx, normalized);
            });
          }
          phase='delivery';
          const deliveries = (
            await db.query(
              "SELECT * FROM report_deliveries WHERE receipt_id=$1 AND status IN ('pending','failed') ORDER BY source_id",
              [row.id],
            )
          ).rows;
          for (const delivery of deliveries) {
            let lock: ReturnType<LockManager['acquire']> | undefined;
            try {
              lock = locks.acquire(`source:${delivery.source_id}`, 'report');
              const run = await engine.ingestReport(
                String(delivery.source_id),
                items as Parameters<CollectorEngine['ingestReport']>[1],
                {
                  receiptId: String(row.id),
                  endpointId: String(row.endpoint_id),
                  filterCode: String(delivery.filter_code),
                },
              );
              if (!run)
                await db.query(
                  "UPDATE report_deliveries SET status='skipped',error='REPORT_SOURCE_REBOUND' WHERE receipt_id=$1 AND source_id=$2",
                  [row.id, delivery.source_id],
                );
            } catch (error) {
              failed = true;
              const code = failureCode(error, 'REPORT_DELIVERY_FAILED');
              // If any delivery needs disk space, protect the whole receipt
              // from a policy stop regardless of target ordering.
              if (!processingError || code === MEDIA_STORAGE_LOW)
                processingError = code;
              // Guest input and parser failures may contain message text; persist only a safe code.
              await db.query(
                "UPDATE report_deliveries SET status='failed',error=$3 WHERE receipt_id=$1 AND source_id=$2",
                [row.id, delivery.source_id, code],
              );
            } finally {
              lock?.release();
            }
          }
        } catch (error) {
          failed = true;
          processingError = failureCode(error, 'REPORT_PROCESSING_FAILED');
        }
        // Never hold a source lock or a DB transaction while evaluating a policy.
        // A bad rule must not strand an already claimed receipt in processing.
        const attempt = Number(row.attempts);
        let delay: number | null = Math.min(3600, 5 * 2 ** attempt);
        if (failed && processingError !== MEDIA_STORAGE_LOW && attempt < maxReportAttempts && options.retryDelay) {
          try {
            const selected = await options.retryDelay({ phase, attempt }, lifetime.signal);
            if (selected === 'stop') delay = null;
            else if (typeof selected === 'number' && Number.isInteger(selected) && selected >= 10 && selected <= 3600)
              delay = selected;
          } catch {
            if (!closing) console.error('Report retry rule unavailable. Using the original delay.');
          }
        }
        await db.query(
          `UPDATE report_receipts SET status=$2,error=$3,
           attempts=CASE WHEN $3=$4 THEN greatest(0,attempts-1) ELSE attempts END,
           next_attempt_at=CASE
             WHEN $3=$4 THEN clock_timestamp()+interval '60 seconds'
             WHEN $5::integer IS NULL THEN 'infinity'::timestamptz
             ELSE clock_timestamp()+$5::integer*interval '1 second' END
           WHERE id=$1`,
          [
            row.id,
            failed ? 'failed' : 'succeeded',
            failed ? (processingError ?? 'REPORT_PROCESSING_FAILED') : null,
            MEDIA_STORAGE_LOW,
            delay,
          ],
        );
      }
      if (dispatching()) await db.transaction(tx => retireReceipts(tx));
    })();
    try {
      await processing;
    } finally {
      processing = undefined;
    }
  }
  async function accept(
    id: string,
    request: IncomingReport,
    signal?: AbortSignal,
  ) {
    if (closing) throw new CollectionError('SERVICE_RESTARTED');
    signal = signal
      ? AbortSignal.any([signal, lifetime.signal])
      : lifetime.signal;
    signal.throwIfAborted();
    const identity = z.string().uuid().toLowerCase().safeParse(id);
    if (!identity.success) throw new CollectionError('REPORT_UNAUTHORIZED');
    id = identity.data;
    if (request.body.length > maxReportBodyBytes)
      throw new CollectionError('BODY_TOO_LARGE');
    const minute = Math.floor(Date.now() / 60000);
    const admission = await db.transaction(async (tx) => {
      if (!accepting()) throw new CollectionError('APPLICATION_DISABLED');
      const row = (
        await tx.query(
          'SELECT * FROM report_endpoints WHERE id=$1 FOR UPDATE',
          [id],
        )
      ).rows[0];
      if (!row || !row.enabled)
        throw new CollectionError('REPORT_UNAUTHORIZED');
      if (row.auth_mode !== 'none') {
        let supplied: string, expected: string;
        if (row.auth_mode === 'hmac-sha1') {
          const secret = options.tokenBox.decrypt(
            String(row.secret_ciphertext ?? ''),
          );
          if (!secret) throw new CollectionError('REPORT_UNAUTHORIZED');
          expected =
            'sha1=' +
            createHmac('sha1', secret).update(request.body).digest('hex');
          supplied = request.signature ?? '';
        } else if (row.auth_mode === 'bearer') {
          expected = String(row.token_hash);
          supplied = hash(
            request.authorization?.startsWith('Bearer ')
              ? request.authorization.slice(7)
              : '',
          );
        } else throw new CollectionError('REPORT_UNAUTHORIZED');
        if (
          !timingSafeEqual(
            Buffer.from(hash(supplied)),
            Buffer.from(hash(expected)),
          )
        )
          throw new CollectionError('REPORT_UNAUTHORIZED');
      }
      const dynamic = row.mode === 'dynamic';
      if (!dynamic && (request.method ?? 'POST') !== 'POST')
        throw new CollectionError('REPORT_METHOD_NOT_ALLOWED');
      const key = request.idempotencyKey;
      if (key !== undefined && !/^[\x21-\x7e]{1,128}$/.test(key))
        throw new CollectionError('INVALID_REPORT_IDEMPOTENCY_KEY');
      const keyHash = key === undefined ? undefined : hash(key);
      const existing = await priorReceipt(
        tx,
        id,
        keyHash,
        request,
        dynamic,
        row.parser_headers as string[],
      );
      if (existing) return existing;
      const input = {
        request: captureRequest(
          request,
          row.parser_headers as string[],
          dynamic,
        ),
      };
      const context = parserInput(input, !dynamic);
      const rate = rates.get(id);
      if (rate?.minute === minute && rate.count >= 120)
        throw new CollectionError('REPORT_RATE_LIMIT');
      rates.set(id, {
        minute,
        count: rate?.minute === minute ? rate.count + 1 : 1,
      });
      if (rates.size > 1000)
        for (const [key, entry] of rates)
          if (entry.minute !== minute) rates.delete(key);
      const code = String(row.code);
      if (!dynamic) return enqueue(tx, id, input, code, { keyHash });
      return {
        input,
        context,
        code,
        keyHash,
        revision: row.revision,
        parserHeaders: row.parser_headers as string[],
        tokenHash: row.token_hash,
      };
    });
    if ('receiptId' in admission) return admission;
    signal.throwIfAborted();
    if (activeHandlers >= 8) throw new CollectionError('REPORT_HANDLER_BUSY');
    activeHandlers++;
    try {
      const capabilities = await options.capabilities?.(false);
      signal.throwIfAborted();
      const result = await parseReport(
        admission.code,
        admission.context,
        options.execute,
        capabilities,
        dynamicReportTimeoutMs,
        signal,
      ).catch((error: unknown) => {
        throw new CollectionError(
          error instanceof CollectionError &&
            (error.code === 'REPORT_RESPONSE_INVALID' ||
              error.code === MEDIA_STORAGE_LOW)
            ? error.code
            : 'REPORT_HANDLER_FAILED',
        );
      });
      signal.throwIfAborted();
      return await db.transaction(async (tx) => {
        const current = (
          await tx.query(
            'SELECT revision,token_hash,enabled FROM report_endpoints WHERE id=$1 FOR UPDATE',
            [id],
          )
        ).rows[0];
        if (
          !current?.enabled ||
          current.revision !== admission.revision ||
          current.token_hash !== admission.tokenHash
        )
          throw new CollectionError('INPUT_CONFLICT');
        const existing = await priorReceipt(
          tx,
          id,
          admission.keyHash,
          request,
          true,
          admission.parserHeaders,
        );
        if (existing) return existing;
        return enqueue(tx, id, admission.input, admission.code, {
          keyHash: admission.keyHash,
          items: result.items,
          response: result.response,
        });
      });
    } finally {
      activeHandlers--;
    }
  }
  return {
    get,
    async list() {
      return (
        await db.query('SELECT * FROM report_endpoints ORDER BY created_at,id')
      ).rows.map(endpoint);
    },
    async save(input: unknown, id?: string) {
      const { expectedRevision, ...patch } =
        reportEndpointPatchSchema.parse(input);
      if (patch.code !== undefined)
        await compile(patch.code, reportParserContract);
      return db.transaction(async (tx) => {
        const previous = id
          ? (
              await tx.query(
                'SELECT * FROM report_endpoints WHERE id=$1 FOR UPDATE',
                [id],
              )
            ).rows[0]
          : undefined;
        if (id && !previous)
          throw new CollectionError('REPORT_ENDPOINT_NOT_FOUND');
        if (
          expectedRevision !== undefined &&
          expectedRevision !== previous?.revision
        )
          throw new CollectionError('INPUT_CONFLICT');
        const value = endpointSchema.parse({
          ...(previous
            ? {
                name: previous.name,
                description: previous.description,
                code: previous.code,
                enabled: previous.enabled,
                authMode: previous.auth_mode,
                mode: previous.mode,
                parserHeaders: previous.parser_headers,
              }
            : {
                description: '',
                enabled: true,
                authMode: 'none',
                mode: 'async',
                parserHeaders: [],
              }),
          ...patch,
        });
        const { authMode } = value;
        const protectedEndpoint = authMode !== 'none';
        const token =
          protectedEndpoint &&
          (!previous?.token_hash || !previous?.secret_ciphertext)
            ? randomBytes(32).toString('base64url')
            : undefined;
        const tokenHash = protectedEndpoint
          ? token
            ? hash(token)
            : previous!.token_hash
          : null;
        const ciphertext = protectedEndpoint
          ? token
            ? options.tokenBox.encrypt(token)
            : previous!.secret_ciphertext
          : null;
        const fields = [
          id ?? randomUUID(),
          value.name,
          value.description,
          value.code,
          value.enabled,
          tokenHash,
          authMode,
          ciphertext,
          [...new Set(value.parserHeaders)],
          value.mode,
        ];
        const row = (
          await tx.query(
            id
              ? `UPDATE report_endpoints SET name=$2,description=$3,code=$4,enabled=$5,token_hash=$6,auth_mode=$7,
                 secret_ciphertext=$8,parser_headers=$9,mode=$10,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`
              : `INSERT INTO report_endpoints(id,name,description,code,enabled,token_hash,auth_mode,secret_ciphertext,parser_headers,mode)
                 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
            fields,
          )
        ).rows[0];
        return { endpoint: endpoint(row), ...(token ? { token } : {}) };
      });
    },
    async rotateToken(id: string, expectedRevision?:number) {
      const token = randomBytes(32).toString('base64url');
      const [saved]=(await db.query(
        `UPDATE report_endpoints SET token_hash=$2,secret_ciphertext=$3,
         revision=revision+1,updated_at=clock_timestamp()
         WHERE id=$1 AND auth_mode <> 'none' AND ($4::integer IS NULL OR revision=$4)
         RETURNING revision`,
        [id,hash(token),options.tokenBox.encrypt(token),expectedRevision??null],
      )).rows;
      if (!saved) {
        const current=await get(id);
        if(!current)throw new CollectionError('REPORT_ENDPOINT_NOT_FOUND');
        if(expectedRevision!==undefined && current.revision!==expectedRevision)
          throw new CollectionError('INPUT_CONFLICT');
        throw new CollectionError('REPORT_TOKEN_NOT_REQUIRED');
      }
      return { token, revision:Number(saved.revision) };
    },
    async delete(id: string, expectedRevision?:number) {
      return db.transaction(async (tx) => {
        const [row]=(await tx.query(
          'SELECT revision FROM report_endpoints WHERE id=$1 FOR UPDATE',
          [id],
        )).rows;
        if(!row)throw new CollectionError('REPORT_ENDPOINT_NOT_FOUND');
        if(expectedRevision!==undefined && row.revision!==expectedRevision)
          throw new CollectionError('INPUT_CONFLICT');
        if (
          (
            await tx.query(
              'SELECT id FROM sources WHERE report_endpoint_id=$1 LIMIT 1',
              [id],
            )
          ).rows.length
        )
          throw new CollectionError('REPORT_ENDPOINT_IN_USE');
        if (
          (
            await tx.query(
              `SELECT id FROM report_receipts WHERE endpoint_id=$1 AND ${activeReceipt} LIMIT 1`,
              [id],
            )
          ).rows.length
        )
          throw new CollectionError('REPORT_ENDPOINT_IN_USE');
        await retireReceipts(tx, id);
        const result = await tx.query(
          'DELETE FROM report_endpoints WHERE id=$1 RETURNING id',
          [id],
        );
        if (!result.rows.length)
          throw new CollectionError('REPORT_ENDPOINT_NOT_FOUND');
        return { deleted: true as const };
      });
    },
    async sample(
      id: string,
      input: { body: unknown } | { request: unknown },
      signal?: AbortSignal,
    ) {
      if (closing) throw new CollectionError('SERVICE_RESTARTED');
      signal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      const check = () => {
        if (closing) throw new CollectionError('SERVICE_RESTARTED');
        if (signal.aborted) throw new CollectionError('EXECUTION_CANCELLED');
      };
      check();
      const completion = Promise.withResolvers<void>();
      intake.add(completion.promise);
      try {
        const value = await get(id);
        check();
        if (!value) throw new CollectionError('REPORT_ENDPOINT_NOT_FOUND');
        const dynamic = value.mode === 'dynamic';
        let payload: ReceiptInput;
        if ('request' in input) {
          const sample = reportRequestSampleSchema.parse(input.request);
          payload = {
            request: captureRequest(
              {
                ...sample,
                body:
                  sample.bodyBase64 === undefined
                    ? Buffer.from(sample.rawText ?? '')
                    : Buffer.from(sample.bodyBase64, 'base64'),
              },
              value.parserHeaders,
              dynamic,
            ),
          };
        } else payload = { body: jsonSchema.parse(input.body) };
        const capabilities = await options.capabilities?.(true);
        check();
        const result = await parseReport(
          value.code,
          parserInput(payload, !dynamic),
          options.execute,
          capabilities,
          dynamic ? dynamicReportTimeoutMs : undefined,
          signal,
        );
        check();
        return dynamic ? result : { items: result.items };
      } catch (error) {
        check();
        throw error;
      } finally {
        intake.delete(completion.promise);
        completion.resolve();
      }
    },
    accept(id: string, request: IncomingReport, signal?: AbortSignal) {
      const pending = accept(id, request, signal);
      intake.add(pending);
      pending.then(
        () => intake.delete(pending),
        () => intake.delete(pending),
      );
      return pending;
    },
    async receipts(id: string) {
      return (
        await db.query(
          `SELECT id,endpoint_id,status,attempts,error,received_at,
        NULLIF(next_attempt_at,'infinity'::timestamptz) AS next_attempt_at,reprocessed_from,
        status='failed' AND ${canRetry} AS retry_scheduled,
        jsonb_array_length(normalized) AS parsed_count,
        (SELECT count(*) FROM report_deliveries d WHERE d.receipt_id=r.id AND d.status='succeeded') AS delivered,
        (SELECT jsonb_agg(jsonb_build_object('sourceId',d.source_id,'sourceName',s.name,
          'status',d.status,'itemCount',d.item_count,'error',d.error) ORDER BY s.name,d.source_id)
          FROM report_deliveries d JOIN sources s ON s.id=d.source_id WHERE d.receipt_id=r.id) AS deliveries
        FROM report_receipts r WHERE endpoint_id=$1 ORDER BY received_at DESC,id DESC LIMIT 100`,
          [id],
        )
      ).rows;
    },
    async reprocess(id: string) {
      return db.transaction(async (tx) => {
        // Keep the original evidence immutable. The new receipt uses today's parser and routing.
        const original = (
          await tx.query(
            'SELECT endpoint_id,body,request,status FROM report_receipts WHERE id=$1',
            [id],
          )
        ).rows[0];
        if (!original) throw new CollectionError('REPORT_RECEIPT_NOT_FOUND');
        if (original.status !== 'succeeded' && original.status !== 'failed')
          throw new CollectionError('REPORT_RECEIPT_BUSY');
        const current = (
          await tx.query(
            'SELECT code,enabled FROM report_endpoints WHERE id=$1 FOR UPDATE',
            [original.endpoint_id],
          )
        ).rows[0];
        if (!current) throw new CollectionError('REPORT_ENDPOINT_NOT_FOUND');
        if (!current.enabled)
          throw new CollectionError('REPORT_ENDPOINT_PAUSED');
        return enqueue(
          tx,
          String(original.endpoint_id),
          storedInput(original),
          String(current.code),
          { reprocessedFrom: id },
        );
      });
    },
    async retry(id: string) {
      return db.transaction(async (tx) => {
        const endpoint = await tx.query(
          `SELECT e.id FROM report_endpoints e JOIN report_receipts r ON r.endpoint_id=e.id
           WHERE r.id=$1 FOR UPDATE OF e`,
          [id],
        );
        if (!endpoint.rows.length)
          throw new CollectionError('REPORT_RECEIPT_NOT_RETRYABLE');
        const receipt = (
          await tx.query(
            `SELECT status,${canRetry} AS retry_scheduled FROM report_receipts WHERE id=$1 FOR UPDATE`,
            [id],
          )
        ).rows[0];
        if (receipt?.status !== 'failed')
          throw new CollectionError('REPORT_RECEIPT_NOT_RETRYABLE');
        if (!receipt.retry_scheduled) await requireBacklogSpace(tx);
        const result = await tx.query(
          `UPDATE report_receipts SET status='pending',attempts=0,error=NULL,next_attempt_at=clock_timestamp()
           WHERE id=$1 AND status='failed' RETURNING id`,
          [id],
        );
        if (!result.rows.length)
          throw new CollectionError('REPORT_RECEIPT_NOT_RETRYABLE');
        return { queued: true as const };
      });
    },
    async recover() {
      await db.query(
        `UPDATE report_receipts SET status=CASE WHEN attempts >= ${maxReportAttempts} THEN 'failed' ELSE 'pending' END,
         error='REPORT_PROCESSING_INTERRUPTED',next_attempt_at=clock_timestamp()
         WHERE status='processing' OR (status='pending' AND attempts >= ${maxReportAttempts})`,
      );
    },
    tick,
    mediaBusy: () => Boolean(processing) || intake.size > 0,
    async close() {
      closing = true;
      lifetime.abort(new CollectionError('SERVICE_RESTARTED'));
      await Promise.allSettled([...intake]);
      await processing;
    },
  };
}
export type ReportService = ReturnType<typeof createReportService>;
