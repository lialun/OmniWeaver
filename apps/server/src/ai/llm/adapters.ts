import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import {
  compile,
  type ExecuteOptions,
  type JsonValue,
} from '@omniweaver/runtime';

export const modelAdapterKey = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const adapterSelectionSchema = z
  .union([modelAdapterKey, z.literal('@default')])
  .nullable();
const revision = z.uuid();
const relativePath = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => validPath(value));
const protocolHeaders = z
  .record(
    z
      .string()
      .regex(/^(?:x-[a-z0-9-]{1,50}|accept|user-agent|[a-z]+-version)$/)
      .refine(allowedHeader)
      .refine(
        (name) =>
          !/(?:^|-)(?:api-?key|key|auth(?:orization)?|token|secret|password|cookie|credential|signature)(?:-|$)/.test(
            name,
          ),
        'Use the protected connection or keyHeader for authentication.',
      ),
    z.string().regex(/^[ -~]{1,1024}$/),
  )
  .refine((headers) => Object.keys(headers).length <= 16);
function allowedHeader(name: string) {
  return !/^x-(?:forwarded|http-method|original-url|rewrite-url|real-ip)/.test(
    name,
  );
}
export const modelAdapterDefinition = z.strictObject({
  key: modelAdapterKey,
  name: z.string().trim().min(1).max(100),
  code: z
    .string()
    .min(1)
    .max(65536)
    .optional()
    .describe(
      'Optional TypeScript converter. Omit for a path/header-only protocol using canonical JSON and SSE.',
    ),
  paths: z
    .strictObject({
      generate: relativePath.optional(),
      models: relativePath.optional(),
      embeddings: relativePath.optional(),
    })
    .optional(),
  headerModels: z
    .array(z.string().min(1).max(200))
    .min(1)
    .max(100)
    .optional()
    .describe(
      'Apply public static headers only to these exact model IDs. Paths and key injection are independent.',
    ),
  headers: protocolHeaders
    .optional()
    .describe(
      'Public headers only. Use {conversationId} for session affinity. Never store credentials here.',
    ),
  // Credentials belong to the connection. Only the host inserts an API key.
  keyHeader: z
    .string()
    .regex(/^(?:x-[a-z0-9-]{1,50}|api-key)$/)
    .refine(allowedHeader)
    .optional(),
});
export const modelAdapterChange = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('default'),
    protocol: z.enum(['chat-completions', 'responses']),
    key: modelAdapterKey.nullable(),
    expectedKey: modelAdapterKey.nullable(),
    expectedRevision: revision.nullable(),
  }),
  z.strictObject({
    action: z.literal('save'),
    definition: modelAdapterDefinition,
    expectedHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    expectedRevision: revision.nullable(),
  }),
  z.strictObject({
    action: z.literal('rollback'),
    key: modelAdapterKey,
    expectedRevision: revision,
  }),
  z.strictObject({
    action: z.literal('delete'),
    key: modelAdapterKey,
    expectedRevision: revision,
  }),
]);
export type ModelAdapterDefinition = z.infer<typeof modelAdapterDefinition>;
export type ModelAdapterVersion = ModelAdapterDefinition & { revision: string };
export type ModelAdapterRecord = ModelAdapterVersion & {
  previous?: ModelAdapterVersion;
};
export type AdapterExecutor = (options: ExecuteOptions) => Promise<JsonValue>;
export const modelAdapterContract = {
  moduleName: '@omniweaver/model',
  declarations: `
export type Json = null | string | number | boolean | Json[] | { [key: string]: Json };
type Shared = { protocol: 'chat-completions'|'responses'; operation: 'models'|'generate'|'embeddings'; model: string; stream: boolean; jsonObject: boolean };
export type Context = Shared & (
  { phase:'request'; body: Json } |
  { phase:'response'; body: Json } |
  { phase:'stream'; read(): Promise<string|null>; emit(sse: string): Promise<void> }
);
export type Output = { body: Json; path?: string; headers?: Record<string,string> } | null;
`,
  entryCheck: `import entry from './entry.js'; import type { Context, Output } from '@omniweaver/model';
const checked: (ctx: Context) => Output | Promise<Output> = entry;`,
};
export const modelAdapterTemplate = `import type { Context, Output } from '@omniweaver/model';
export default async function adapt(ctx: Context): Promise<Output> {
  if (ctx.phase === 'request') return { body: ctx.body };
  if (ctx.phase === 'response') return { body: ctx.body };
  for (;;) {
    const chunk = await ctx.read();
    if (chunk === null) break;
    await ctx.emit(chunk);
  }
  return null;
}`;
export const modelAdapterSample = z.strictObject({
  protocol: z.enum(['chat-completions', 'responses']),
  operation: z.enum(['generate', 'models', 'embeddings']),
  model: z.string().max(200),
  requestJson: z.string().max(32000),
  responseText: z.string().max(64000),
  stream: z.boolean().optional(),
});
const invalid = (
  stage: 'request' | 'response' | 'stream' | 'sample' = 'request',
) =>
  new CollectionError(
    'LLM_ADAPTER_INVALID',
    {
      request: '请求转换失败，请核对相对路径、请求头和返回的 body。',
      response: '非流式响应转换失败，请检查上游 JSON 和返回的 body。',
      stream: '流式转换失败，请检查跨分片事件、结束标记和读写顺序。',
      sample: '试跑样本无效，请检查输入 JSON 和输出大小。',
    }[stage],
  );
const output = z.strictObject({
  path: relativePath.optional(),
  headers: protocolHeaders.optional(),
  body: z.unknown(),
});
export function adapterFingerprint(definition: ModelAdapterDefinition) {
  const { key, name, code, keyHeader, paths, headers } = definition;
  const sorted = (map: Record<string, string | undefined> | undefined) =>
    Object.entries(map ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256')
    .update(
      JSON.stringify([
        key,
        name,
        code,
        keyHeader,
        sorted(paths),
        sorted(headers),
        definition.headerModels?.slice().sort(),
      ]),
    )
    .digest('hex');
}
export async function prepareModelAdapter(
  definition: ModelAdapterDefinition,
  signal?: AbortSignal,
) {
  if (!definition.code) {
    if (
      !definition.keyHeader &&
      !Object.keys(definition.headers ?? {}).length &&
      !Object.keys(definition.paths ?? {}).length
    )
      throw invalid();
    return;
  }
  const compiled = await compile(definition.code, modelAdapterContract, {
    signal,
  });
  if (Object.keys(compiled.dependencies ?? {}).length)
    throw new CollectionError(
      'LLM_ADAPTER_DEPENDENCIES',
      '模型转换代码不能安装外部依赖。',
    );
  return compiled;
}
const factory =
  '(input,call)=>input.phase==="stream"?{...input,read:()=>call("read",[]),emit:text=>call("emit",[text])}:input';
type CallInfo = {
  protocol: string;
  model: string;
  operation: 'models' | 'generate' | 'embeddings';
  stream: boolean;
  jsonObject: boolean;
};
const maxChars = 16 * 1024 * 1024;
function validPath(path: string) {
  return (
    !path.includes('://') &&
    /^[a-zA-Z0-9_~.-][a-zA-Z0-9_~.\-/:]*(?:\?[^#\\\s]*)?$/.test(path) &&
    !path
      .split('?')[0]!
      .split('/')
      .some((p) => p === '.' || p === '..')
  );
}
function target(base: URL, path: string) {
  if (!validPath(path)) throw invalid();
  const dest = new URL(base.href);
  dest.pathname = base.pathname.replace(/\/$/, '') + '/' + path.split('?')[0];
  if (path.includes('?')) dest.search = path.slice(path.indexOf('?'));
  return dest.href;
}
export function bindModelAdapter(
  definition: ModelAdapterVersion,
  execute: AdapterExecutor,
) {
  const { revision } = definition;
  return {
    revision,
    hash: adapterFingerprint(definition),
    async prepare(
      url: string,
      init: RequestInit,
      protocol: string,
      base: string,
      apiKey?: string,
    ) {
      const signal = init.signal ?? undefined;
      const catalog = init.method === 'GET';
      const request =
        (definition.code || definition.headerModels) &&
        typeof init.body === 'string'
          ? JSON.parse(init.body)
          : null;
      const info: CallInfo = {
        protocol,
        operation: catalog
          ? 'models'
          : url.endsWith('/embeddings')
            ? 'embeddings'
            : 'generate',
        model: typeof request?.model === 'string' ? request.model : '',
        stream: request?.stream === true,
        jsonObject:
          (protocol === 'responses'
            ? request?.text?.format?.type
            : request?.response_format?.type) === 'json_object',
      };
      const prepared = await prepareModelAdapter(definition, signal);
      const run = async (
        input: JsonValue & { phase: 'request' | 'response' | 'stream' },
        capabilities: ExecuteOptions['capabilities'] = {},
        scope = signal,
      ) => {
        if (!prepared) throw invalid();
        try {
          return await execute({
            prepared,
            signal: scope,
            waitForCapacity: true,
            contextFactory: factory,
            input,
            capabilities,
            limits: {
              timeoutMs:
                info.stream && Object.keys(capabilities).length
                  ? 300000
                  : 15000,
              maxCalls: 32768,
              maxMessageChars: maxChars,
            },
          });
        } catch (error) {
          scope?.throwIfAborted();
          if (
            error instanceof Error &&
            [
              'EXECUTION_LIMIT',
              'SANDBOX_TIMEOUT',
              'SANDBOX_PREPARATION_FAILED',
            ].includes(error.message.split(':')[0])
          )
            throw new CollectionError(error.message.split(':')[0]);
          throw invalid(input.phase);
        }
      };
      const converted = output.safeParse(
        prepared
          ? await run({ ...info, phase: 'request', body: request })
          : { body: request },
      );
      if (!converted.success || !Object.hasOwn(converted.data, 'body'))
        throw invalid();
      const { body } = converted.data;
      const path = converted.data.path ?? definition.paths?.[info.operation];
      const extra = {
        ...(!definition.headerModels ||
        definition.headerModels.includes(info.model)
          ? definition.headers
          : {}),
        ...converted.data.headers,
      };
      const headers = new Headers(init.headers);
      if (extra) {
        if (Object.keys(extra).length > 16) throw invalid();
        for (const [name, value] of Object.entries(extra)) {
          if (!allowedHeader(name)) throw invalid();
          if (!headers.has(name) || name === 'user-agent' || name === 'accept')
            headers.set(
              name,
              value.replaceAll(
                '{conversationId}',
                () => headers.get('session_id') ?? '',
              ),
            );
        }
      }
      if (definition.keyHeader && apiKey) {
        headers.delete('authorization');
        headers.set(definition.keyHeader, apiKey);
      }
      const destination =
        path === undefined ? url : target(new URL(base), path);
      if (new URL(destination).origin !== new URL(base).origin) throw invalid();
      const wire: RequestInit = {
        ...init,
        headers,
        body: catalog ? undefined : prepared ? JSON.stringify(body) : init.body,
        redirect: 'manual',
      };
      async function decode(response: Response) {
        if (!prepared || !response.ok || !response.body) return response;
        const meta = new Headers();
        for (const key of ['x-request-id', 'request-id']) {
          const value = response.headers.get(key);
          if (value) meta.set(key, value);
        }
        if (!info.stream) {
          let input: JsonValue;
          try {
            input = await response.json();
          } catch (error) {
            if (error instanceof CollectionError) throw error;
            throw invalid('response');
          }
          const value = await run({ ...info, phase: 'response', body: input });
          if (
            !value ||
            typeof value !== 'object' ||
            Array.isArray(value) ||
            !Object.hasOwn(value, 'body')
          )
            throw invalid('response');
          return Response.json(value.body, {
            status: response.status,
            headers: meta,
          });
        }
        const cancel = new AbortController();
        const streamSignal = signal
          ? AbortSignal.any([signal, cancel.signal])
          : cancel.signal;
        const source = response.body.getReader();
        const channel = new TransformStream<Uint8Array, Uint8Array>();
        const writer = channel.writable.getWriter();
        const encoder = new TextEncoder(),
          decoder = new TextDecoder();
        let ended = false,
          reading = false,
          writing = false;
        const stop = () => {
          void source.cancel().catch(() => {});
          void writer.abort(invalid('stream')).catch(() => {});
        };
        streamSignal.addEventListener('abort', stop, { once: true });
        if (streamSignal.aborted) stop();
        void writer.closed.catch(() => cancel.abort());
        const result = run(
          { ...info, phase: 'stream' },
          {
            read: async (_, active) => {
              if (ended) return null;
              if (reading) throw invalid('stream');
              reading = true;
              const stopRead = () => {
                void source.cancel().catch(() => {});
              };
              active.addEventListener('abort', stopRead, { once: true });
              try {
                while (true) {
                  const chunk = await source.read();
                  if (chunk.done) {
                    ended = true;
                    return decoder.decode() || null;
                  }
                  const text = decoder.decode(chunk.value, { stream: true });
                  if (text) return text;
                }
              } finally {
                reading = false;
                active.removeEventListener('abort', stopRead);
              }
            },
            emit: async ([text], active) => {
              if (writing || typeof text !== 'string' || text.length > maxChars)
                throw invalid('stream');
              writing = true;
              const stopWrite = () => {
                void writer.abort(invalid('stream')).catch(() => {});
              };
              active.addEventListener('abort', stopWrite, { once: true });
              try {
                await writer.write(encoder.encode(text));
                return null;
              } finally {
                writing = false;
                active.removeEventListener('abort', stopWrite);
              }
            },
          },
          streamSignal,
        );
        void result
          .then(
            () => writer.close(),
            (error) => writer.abort(error),
          )
          .catch(() => {})
          .finally(async () => {
            streamSignal.removeEventListener('abort', stop);
            await source.cancel().catch(() => {});
            source.releaseLock();
          });
        meta.set('content-type', 'text/event-stream');
        return new Response(channel.readable, {
          status: response.status,
          headers: meta,
        });
      }
      return { destination, wire, decode };
    },
  };
}
export type BoundModelAdapter = ReturnType<typeof bindModelAdapter>;

export async function previewModelAdapter(
  definition: ModelAdapterDefinition,
  sample: z.infer<typeof modelAdapterSample> | undefined,
  execute: AdapterExecutor,
  signal?: AbortSignal,
) {
  await prepareModelAdapter(definition, signal);
  const hash = adapterFingerprint(definition);
  if (!sample) return { valid: true, hash, simulated: false };
  if (sample.stream && sample.operation !== 'generate') throw invalid('sample');
  const catalog = sample.operation === 'models';
  let input;
  try {
    input = JSON.parse(sample.requestJson);
  } catch {
    throw invalid('sample');
  }
  if (!catalog && (!input || typeof input !== 'object' || Array.isArray(input)))
    throw invalid('sample');
  const url = 'https://fixture.invalid/api';
  const adapter = bindModelAdapter(
    { ...definition, revision: 'draft' },
    execute,
  );
  const { destination, wire, decode } = await adapter.prepare(
    url +
      (catalog
        ? '/models'
        : sample.operation === 'embeddings'
          ? '/embeddings'
          : sample.protocol === 'responses'
            ? '/responses'
            : '/chat/completions'),
    {
      method: catalog ? 'GET' : 'POST',
      signal,
      body: catalog
        ? undefined
        : JSON.stringify({
            ...input,
            model: sample.model,
            stream: !!sample.stream,
          }),
    },
    sample.protocol,
    url,
  );
  const output = await decode(new Response(sample.responseText));
  const reader = output.body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if ((size += part.value.length) > 128 * 1024) throw invalid('sample');
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return {
    valid: true,
    hash,
    simulated: true,
    path: destination.slice(url.length),
    requestJson: typeof wire.body === 'string' ? wire.body : null,
    responseText: Buffer.concat(chunks).toString('utf8'),
  };
}
