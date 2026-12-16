import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import { decodeText } from '@omniweaver/collector-sdk/host';
import type { PlatformServices, ToolAdder } from './index.ts';
import { redact } from '../redaction.ts';
export function registerNetworkTools(
  options: PlatformServices,
  add: ToolAdder,
) {
  add(
    'network_diagnose',
    'Diagnose network routes',
    'Compare anonymous HTTP access to a target and two independent public control sites through direct and configured platform-proxy routes. Returns safe status/error evidence, never proxy credentials. Does not change source settings. A route failure does not establish a global outage.',
    z.object({ url: z.string().url().max(4000) }).strict(),
    { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
    'read',
    { skills: ['omniweaver-repair-source'] },
    async ({ url }, ctx) => {
      if (!options.networkDiagnose)
        throw new CollectionError('HTTP_UNAVAILABLE');
      return options.networkDiagnose(
        url,
        ctx?.signal ?? AbortSignal.timeout(12000),
      );
    },
    z.object({}).passthrough(),
  );
  add(
    'http_request',
    'Make bounded HTTP request',
    'Request through the host DNS/IP broker. Optional managed auth requires an explicit task connection grant, matching connection network grant and credential destination. Authenticated requests refuse redirects and return only declared public JSON paths; no credentials are returned. Check status and provider business codes.',
    z
      .object({
        url: z.string().url().max(4000),
        method: z
          .enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])
          .default('GET'),
        headers: z
          .record(z.string().max(100), z.string().max(2000))
          .default({}),
        body: z
          .string()
          .max(256 * 1024)
          .optional(),
        maxRedirects: z
          .number()
          .int()
          .min(0)
          .max(10)
          .optional()
          .describe(
            'Lower redirect ceiling; 0 refuses redirects. Cannot raise the host limit.',
          ),
        auth: z
          .object({
            connectionId: z.uuid().toLowerCase(),
            grant: z.string().min(1).max(120),
            secretName: z.string().min(1).max(120),
          })
          .strict()
          .optional(),
      })
      .strict(),
    { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    'write',
    { skills: ['omniweaver-overview'] },
    async (input, ctx) => {
      if (input.auth && options.applications?.enabled('accounts') === false)
        throw new CollectionError('APPLICATION_DISABLED');
      if (!options.taskRequest) throw new CollectionError('HTTP_UNAVAILABLE');
      if (
        Object.keys(input.headers).some((k) =>
          /^(authorization|proxy-authorization|cookie|host|set-cookie)$/i.test(
            k,
          ),
        )
      )
        throw new CollectionError(
          'HTTP_HEADER_DENIED',
          '该 HTTP 能力不接受凭据或宿主路由请求头；需要认证时请选择已配置的托管连接与网络授权。',
        );
      let requester = options.taskRequest;
      let credential: string | undefined;
      let publicPaths: string[] | undefined;
      if (input.auth) {
        if (
          ctx?.taskRun &&
          !ctx.httpAuthConnectionIds?.includes(input.auth.connectionId)
        )
          throw new CollectionError('TASK_RESOURCE_DENIED');
        const connection = await options.authStore.getConnection(
          input.auth.connectionId,
        );
        const grant = connection?.policy.network.find(
          (g) => g.id === input.auth!.grant,
        );
        const url = new URL(input.url);
        if (
          !connection ||
          !grant ||
          url.protocol !== 'https:' ||
          url.origin !== grant.origin ||
          !grant.methods.includes(input.method) ||
          !(
            url.pathname === grant.pathPrefix ||
            url.pathname.startsWith(grant.pathPrefix.replace(/\/$/, '') + '/')
          )
        )
          throw new CollectionError('AUTH_REQUEST_DENIED');
        if (input.maxRedirects)
          throw new CollectionError('AUTH_REQUEST_DENIED');
        const target = connection.credentialTargets.find(
          (t) => t.secretName === input.auth!.secretName,
        );
        if (
          !target ||
          !['secret', 'oauth2', 'cookie_header'].includes(target.format)
        )
          throw new CollectionError('AUTH_CREDENTIAL_INVALID');
        credential = await options.auth.resolveCredential(
          connection.id,
          target.secretName,
          input.url,
          target.format === 'cookie_header' ? 'cookie_header' : undefined,
        );
        if (!credential) throw new CollectionError('AUTH_REAUTH_REQUIRED');
        input.headers[
          target.format === 'cookie_header' ? 'cookie' : 'authorization'
        ] =
          target.format === 'cookie_header'
            ? credential
            : 'Bearer ' + credential;
        publicPaths = grant.publicResponsePaths;
        if (
          publicPaths.some(
            (p) =>
              !p ||
              p === '/' ||
              /(token|secret|password|cookie|authorization)/i.test(p),
          )
        )
          throw new CollectionError('AUTH_REQUEST_DENIED');
        requester =
          (await options.taskRequestForConnection?.(connection.useProxy)) ??
          requester;
      }
      const response = await requester(
        input.url,
        {
          method: input.method,
          headers: input.headers,
          body: input.body,
          maxRedirects: input.auth ? 0 : input.maxRedirects,
        },
        ctx?.signal ?? AbortSignal.timeout(30_000),
      );
      let body = decodeText(response.body, response.headers['content-type']);
      if (publicPaths) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          parsed = null;
        }
        const visible: Record<string, unknown> = {};
        for (const path of publicPaths) {
          let value = parsed;
          for (const key of path
            .slice(1)
            .split('/')
            .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))) {
            value =
              value && typeof value === 'object' && Object.hasOwn(value, key)
                ? (value as Record<string, unknown>)[key]
                : undefined;
          }
          if (value !== undefined) visible[path] = value;
        }
        body = JSON.stringify(redact(visible, credential ? [credential] : []));
      }
      return {
        status: response.status,
        url: response.url,
        headers: Object.fromEntries(
          Object.entries(response.headers).filter(([key]) =>
            input.auth
              ? key.toLowerCase() === 'content-type'
              : !/(cookie|authorization)/i.test(key),
          ),
        ),
        body,
      };
    },
    z.object({
      status: z.number(),
      url: z.string(),
      headers: z.record(z.string(), z.string()),
      body: z.string(),
    }),
  );
}
