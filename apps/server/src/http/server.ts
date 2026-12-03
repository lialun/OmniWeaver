import type { AiUsageService } from '../ai/usage.ts';
import { taskHttp } from '../tasks/http.ts';
import { researchHttp } from '../research/http.ts';
import { topicHttp } from '../topics/http.ts';
import type { TopicService } from '../topics/service.ts';
import type { ResearchService } from '../research/service.ts';
import type { TaskService } from '../tasks/service.ts';
import type { TaskMcpService } from '../tasks/mcp.ts';
import {
  getPrivateNetworkAllowlist,
  setPrivateNetworkAllowlist,
} from '../settings-network.ts';
import { maxReportBodyBytes, type ReportService } from '../report/service.ts';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import {
  CollectionError,
  collectorContract,
  formatFailure,
  toCollectionError,
} from '@omniweaver/collector-engine';
import type { CollectorEngine } from '@omniweaver/collector-engine';
import type {
  AssetStore,
  BrowserRuntime,
} from '@omniweaver/collector-sdk/host';
import { parseProxyUrl } from '@omniweaver/collector-sdk/host';
import { rssTemplate } from '@omniweaver/collector-sdk/guest';
import type { LlmSettings } from '../ai/llm/settings.ts';
import type { LlmClient } from '../ai/llm/client.ts';
import type { RepairService } from '../repair/service.ts';
import type { SecretStore } from '../persistence/secrets.ts';
import {
  getPlatformLanguage,
  platformLanguageKey,
  platformLanguages,
  type SettingsStore,
} from '../persistence/settings.ts';
import type { ArticleTranslations } from '../source/translation.ts';
import type { ModelInfoService } from '../ai/llm/model-info.ts';
import type { AuthService } from '../auth/service.ts';
import { declaredAuth } from '../auth/requirements.ts';
import type { AuthStore } from '../persistence/auth-store.ts';
import type { McpStore } from '../persistence/mcp-store.ts';
import type { ConversationStore } from '../persistence/conversation-store.ts';
import type { SourceService } from '../source/service.ts';
import { itemMedia } from '../source/service.ts';
import type { PlatformBrowserService } from '../browser/service.ts';
import type { UiAgentService } from '../ai/agent.ts';
import type { createMcpHttpHandler } from '../ai/mcp/http.ts';

const digest = (text: string) => createHash('sha256').update(text).digest();
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const researchErrorStatuses = new Map([
  ['RESEARCH_TASK_NOT_FOUND', 404],
  ['RESEARCH_RUN_NOT_FOUND', 404],
  ['RESEARCH_BUSY', 409],
  ['RESEARCH_TASK_REFERENCED', 409],
  ['RESEARCH_LLM_DISABLED', 409],
  ['RESEARCH_UNAVAILABLE', 503],
  ['RESEARCH_STORE_FAILED', 503],
]);
const topicErrorStatuses = new Map([
  ['TOPIC_NOT_FOUND', 404],
  ['TOPIC_REVISION_CONFLICT', 409],
  ['TOPIC_TASK_ASSIGNED', 409],
  ['TOPIC_WORKFLOW_IN_USE', 409],
  ['TOPICS_UNAVAILABLE', 503],
  ['TABLE_UPSTREAM_UNAVAILABLE', 409],
  ['TABLE_PUBLICATION_CYCLE', 409],
  ['TABLE_PUBLICATION_SCHEMA_FIXED', 409],
  ['TABLE_PUBLISHER_REQUIRED', 403],
]);
const reportErrorStatuses = new Map([
  ['REPORT_UNAUTHORIZED', 401],
  ['REPORT_ENDPOINT_NOT_FOUND', 404],
  ['REPORT_RECEIPT_NOT_FOUND', 404],
  ['REPORT_RECEIPT_BUSY', 409],
  ['REPORT_ENDPOINT_PAUSED', 409],
  ['REPORT_IDEMPOTENCY_CONFLICT', 409],
  ['REPORT_METHOD_NOT_ALLOWED', 405],
  ['REPORT_HANDLER_FAILED', 502],
  ['REPORT_RESPONSE_INVALID', 502],
  ['REPORT_HANDLER_BUSY', 503],
  ['REPORT_ENCODING_UNSUPPORTED', 415],
  ['REPORT_BACKLOG_FULL', 429],
  ['REPORT_RATE_LIMIT', 429],
  ['REPORT_UNAVAILABLE', 503],
  ['MEDIA_STORAGE_LOW', 507],
  ['STORAGE_UNAVAILABLE', 503],
  ['STORAGE_ITEM_PROTECTED', 409],
  ['STORAGE_PREVIEW_CHANGED', 409],
]);
function send(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}
function html(
  res: ServerResponse,
  status: number,
  title: string,
  message: string,
) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  res.end(
    `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
      `<body style="font:16px system-ui;padding:3rem;max-width:42rem;margin:auto">` +
      `<h1>${title}</h1><p>${message}</p></body>`,
  );
}
async function rawBody(req: IncomingMessage, limit = 256 * 1024) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const value of req) {
    const chunk = Buffer.from(value);
    size += chunk.length;
    if (size > limit) throw new CollectionError('BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function body(req: IncomingMessage, limit = 256 * 1024) {
  const raw = await rawBody(req, limit);
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new CollectionError('INVALID_JSON');
  }
}
async function form(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const value of req) {
    const chunk = Buffer.from(value);
    size += chunk.length;
    if (size > 64 * 1024) throw new CollectionError('BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}
function pagination(value: string | null, fallback: number, max: number) {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || Number(value) > max)
    throw new CollectionError('INVALID_PAGINATION');
  return Number(value);
}

export interface ApiDependencies {
  aiUsage?: AiUsageService;
  previewAssets?: AssetStore;
  articleTranslations?: ArticleTranslations;
  tables?: import('../tables/service.ts').TableService;
  components?: () => unknown;
  research?: ResearchService;
  topics?: TopicService;
  tasks?: TaskService;
  taskMcp?: TaskMcpService;
  reports?: ReportService;
  /** Host-only cached visual representation; no business mutation or AI tool. */
  sourceIcon?: ReturnType<
    typeof import('../site/icon.ts').createSiteIcons
  >['get'];
  /** Public visual metadata only; shared discovery/cache with source icons. */
  authSiteIcon?: (
    key: string,
  ) => Promise<import('../site/icon.ts').SiteIcon | undefined>;
  sources: SourceService;
  auth: AuthService;
  authStore: AuthStore;
  browser: PlatformBrowserService;
  temporaryAssets: AssetStore;
  agent: UiAgentService;
  mcp: McpStore;
  conversations: ConversationStore;
  llm: LlmClient;
  mcpHttp: ReturnType<typeof createMcpHttpHandler>;
  publicBaseUrl: string;
}

export function createApiServer(
  engine: CollectorEngine,
  apiToken: string,
  onError: (error: unknown) => void = () => {},
  assets?: AssetStore,
  secretStore?: SecretStore,
  settingsStore?: SettingsStore,
  envProxyUrl?: string,
  browserRuntime?: BrowserRuntime,
  llmSettings?: LlmSettings,
  repairService?: RepairService,
  modelInfo?: ModelInfoService,
  dependencies?: ApiDependencies,
) {
  if (apiToken.length < 24)
    throw new Error('API_TOKEN must contain at least 24 characters');
  const tokenHash = digest(`Bearer ${apiToken}`);
  const pairFailures = new Map<string, { at: number; count: number }>();
  const fallbackSources = dependencies?.sources;
  const sourceList = async () =>
    fallbackSources
      ? fallbackSources.list()
      : (await engine.listSourceSummaries()).map((source) => ({
          ...source,
          repairing: false,
        }));
  const sourceGet = async (id: string, includeCode = true) =>
    fallbackSources
      ? fallbackSources.get(id, includeCode)
      : engine.store.getSource(id);
  const sourcePreview = (input: unknown, signal?: AbortSignal, id?: string) =>
    fallbackSources
      ? fallbackSources.preview(input, signal, id)
      : engine.preview(input, signal, id);
  const sourceCreate = (input: unknown) =>
    fallbackSources ? fallbackSources.create(input) : engine.saveSource(input);
  const sourceUpdate = async (id: string, patch: unknown) => {
    if (fallbackSources) return fallbackSources.update(id, patch);
    const existing = await engine.store.getSource(id);
    if (!existing) throw new CollectionError('SOURCE_NOT_FOUND');
    const value =
      patch && typeof patch === 'object' && !Array.isArray(patch)
        ? (patch as Record<string, unknown>)
        : {};
    return engine.saveSource(
      {
        description: value.description ?? existing.description,
        dependencies: value.dependencies ?? existing.dependencies,
        report: Object.hasOwn(value, 'report') ? value.report : existing.report,
        name: (value.name as string) ?? existing.name,
        url: (value.url as string) ?? existing.url,
        type: (value.type as typeof existing.type) ?? existing.type,
        code: (value.code as string) ?? existing.code,
        config: (value.config as typeof existing.config) ?? existing.config,
        useProxy: (value.useProxy as boolean) ?? existing.useProxy,
        browserProvider: Object.hasOwn(value, 'browserProvider')
          ? value.browserProvider
          : existing.browserProvider,
        enabled: (value.enabled as boolean) ?? existing.enabled,
        intervalSeconds:
          (value.intervalSeconds as number) ?? existing.intervalSeconds,
      },
      id,
    );
  };
  const sourceRun = (id: string, signal?: AbortSignal) =>
    fallbackSources
      ? fallbackSources.run(id, signal)
      : engine.runSource(id, signal);
  const sourceRepairs = (id: string, limit: number) =>
    fallbackSources
      ? fallbackSources.repairs(id, limit)
      : (repairService?.list(id, limit) ?? Promise.resolve([]));
  const repairGet = async (id: string) =>
    fallbackSources ? fallbackSources.getRepair(id) : repairService?.get(id);
  const sourceRepair = async (id: string) => {
    if (fallbackSources) return fallbackSources.repair(id);
    if (!repairService) throw new CollectionError('REPAIR_UNAVAILABLE');
    return repairService.start(id);
  };
  const sourceRuns = (id: string, limit: number) =>
    engine.store.listRuns(id, limit);
  const sourceItems = (id: string, limit: number, offset: number) =>
    fallbackSources
      ? fallbackSources.items(id, limit, offset)
      : engine.store.listItems(id, limit, offset);

  async function proxySettings() {
    if (!settingsStore)
      return {
        configured: false,
        url: null,
        hasCredentials: false,
        source: null,
      };
    const stored = await settingsStore.get('proxy_url');
    const effective = stored ?? envProxyUrl;
    if (!effective)
      return {
        configured: false,
        url: null,
        hasCredentials: false,
        source: null,
      };
    const proxy = parseProxyUrl(effective);
    return {
      configured: true,
      url: proxy.server,
      hasCredentials: Boolean(proxy.username || proxy.password),
      source: stored ? 'database' : 'environment',
    };
  }

  function authAvailable() {
    if (!dependencies)
      throw new CollectionError('AUTH_UNAVAILABLE', '动态认证服务未初始化');
    return dependencies;
  }

  async function callback(
    req: IncomingMessage,
    res: ServerResponse,
    bindingKey: string,
    kind: 'oauth2' | 'custom',
    profileOrChannel: string,
  ) {
    const auth = authAvailable().auth;
    const params =
      req.method === 'POST'
        ? await form(req)
        : new URL(req.url ?? '/', 'http://localhost').searchParams;
    const result =
      kind === 'oauth2'
        ? await auth.handleOAuthCallback(bindingKey, profileOrChannel, params)
        : await auth.handleCustomCallback(bindingKey, profileOrChannel, params);
    const ok = result.status === 'accepted' || result.status === 'completed';
    html(
      res,
      ok ? 200 : 400,
      ok ? '登录回调已接收' : '登录回调未完成',
      ok
        ? '可以关闭此页面并返回 OmniWeaver。'
        : '请返回 OmniWeaver 查看登录状态。',
    );
  }

  return createServer(
    { requestTimeout: 120_000, headersTimeout: 10_000 },
    async (req, res) => {
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (req.method === 'GET' && url.pathname === '/health') {
          send(res, 200, { status: 'ok' });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/mcp/pair') {
          const input = await body(req, 16 * 1024);
          const key = req.socket.remoteAddress ?? 'unknown';
          const failures = pairFailures.get(key);
          const now = Date.now();
          if (failures && failures.at > now - 60_000 && failures.count >= 5) {
            send(res, 429, { error: 'PAIRING_FAILED' });
            return;
          }
          if (
            !dependencies ||
            !input ||
            typeof input.code !== 'string' ||
            typeof input.clientName !== 'string' ||
            !input.clientName.trim() ||
            input.clientName.length > 80
          ) {
            send(res, 400, { error: 'PAIRING_FAILED' });
            return;
          }
          const result = await dependencies.mcp.redeemPairCode(
            input.code,
            input.clientName,
          );
          if (!result) {
            pairFailures.set(key, {
              at: now,
              count:
                (failures?.at ?? 0) > now - 60_000
                  ? (failures?.count ?? 0) + 1
                  : 1,
            });
            send(res, 400, { error: 'PAIRING_FAILED' });
            return;
          }
          pairFailures.delete(key);
          send(res, 200, result);
          return;
        }
        if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) {
          if (!dependencies) {
            send(res, 503, { error: 'MCP_UNAVAILABLE' });
            return;
          }
          if (!(await dependencies.mcpHttp.authenticate(req))) {
            res.writeHead(401, {
              'content-type': 'application/json',
              'www-authenticate': 'Bearer',
            });
            res.end(JSON.stringify({ error: 'UNAUTHORIZED' }));
            return;
          }
          await dependencies.mcpHttp.handle(req, res);
          return;
        }
        const oauthCallback =
          /^\/api\/auth\/callback\/oauth2\/([a-z0-9][a-z0-9_-]{0,127})\/([a-z0-9][a-z0-9_-]{0,127})$/.exec(
            url.pathname,
          );
        if (oauthCallback) {
          await callback(
            req,
            res,
            oauthCallback[1],
            'oauth2',
            oauthCallback[2],
          );
          return;
        }
        const customCallback =
          /^\/api\/auth\/callback\/custom\/([a-z0-9][a-z0-9_-]{0,127})\/([a-z0-9][a-z0-9_.-]{0,127})$/.exec(
            url.pathname,
          );
        if (customCallback) {
          await callback(
            req,
            res,
            customCallback[1],
            'custom',
            customCallback[2],
          );
          return;
        }

        const reportPath = /^\/report\/([0-9a-f-]{36})$/.exec(url.pathname);
        if (reportPath) {
          if (!dependencies?.reports)
            throw new CollectionError('REPORT_UNAVAILABLE');
          if (Number(req.headers['content-length']) > maxReportBodyBytes)
            throw new CollectionError('BODY_TOO_LARGE');
          const target = req.url ?? '';
          const queryOffset = target.indexOf('?');
          // Endpoint credentials are checked before persisting the bounded body.
          const received = await dependencies.reports.accept(
            reportPath[1],
            {
              method: req.method,
              queryString:
                queryOffset === -1 ? '' : target.slice(queryOffset + 1),
              authorization: req.headers.authorization,
              signature: String(req.headers['x-signature'] ?? ''),
              contentType: req.headers['content-type'],
              contentEncoding: req.headers['content-encoding'],
              idempotencyKey:
                req.headersDistinct['idempotency-key']?.join(', '),
              headers: req.headers,
              body: await rawBody(req, maxReportBodyBytes),
            },
            controller.signal,
          );
          if (received.response) {
            const {
              status = 200,
              headers,
              body,
              bodyBase64,
            } = received.response;
            res.setHeader('content-type', 'text/plain; charset=utf-8');
            for (const [name, value] of Object.entries(headers ?? {}))
              res.setHeader(name, value);
            res.setHeader('cache-control', 'no-store');
            res.setHeader(
              'content-security-policy',
              "sandbox; default-src 'none'",
            );
            res.setHeader('referrer-policy', 'no-referrer');
            res.setHeader('x-content-type-options', 'nosniff');
            res.writeHead(status);
            res.end(
              req.method === 'HEAD'
                ? undefined
                : bodyBase64 === undefined
                  ? body
                  : Buffer.from(bodyBase64, 'base64'),
            );
          } else send(res, 202, received);
          return;
        }

        if (
          !timingSafeEqual(digest(req.headers.authorization ?? ''), tokenHash)
        ) {
          send(res, 401, { error: 'UNAUTHORIZED' });
          return;
        }

        if (
          await taskHttp({
            req,
            res,
            url,
            tasks: dependencies?.tasks,
            tables: dependencies?.tables,
            components: dependencies?.components,
            mcp: dependencies?.taskMcp,
            body,
            send,
          })
        )
          return;
        if (
          await topicHttp({
            req,
            res,
            url,
            topics: dependencies?.topics,
            tables: dependencies?.tables,
            body,
            send,
          })
        )
          return;
        if (
          await researchHttp({
            req,
            res,
            url,
            research: dependencies?.research,
            body,
            send,
          })
        )
          return;
        const reportAdmin =
          /^\/api\/report-endpoints(?:\/([0-9a-f-]{36})(?:\/(token|sample|receipts))?)?$/.exec(
            url.pathname,
          );
        if (reportAdmin) {
          const reports = dependencies?.reports;
          if (!reports) throw new CollectionError('REPORT_UNAVAILABLE');
          const [, id, action] = reportAdmin;
          if (!id && req.method === 'GET')
            send(res, 200, {
              items: await reports.list(),
            });
          else if (!id && req.method === 'POST')
            send(res, 201, await reports.save(await body(req)));
          else if (id && action === 'token' && req.method === 'POST')
            send(res, 200, await reports.rotateToken(id));
          else if (id && action === 'sample' && req.method === 'POST') {
            // A JSON envelope preserves the sample text and metadata through the owner API.
            const input =
              url.searchParams.get('input') === 'request'
                ? { request: await body(req, 2 * 1024 * 1024) }
                : { body: await body(req) };
            send(res, 200, await reports.sample(id, input));
          } else if (id && action === 'receipts' && req.method === 'GET')
            send(res, 200, { items: await reports.receipts(id) });
          else if (
            id &&
            !action &&
            (req.method === 'PUT' || req.method === 'PATCH')
          )
            send(res, 200, await reports.save(await body(req), id));
          else if (id && !action && req.method === 'DELETE')
            send(res, 200, await reports.delete(id));
          else if (id && !action && req.method === 'GET') {
            const endpoint = await reports.get(id);
            if (!endpoint)
              throw new CollectionError('REPORT_ENDPOINT_NOT_FOUND');
            send(res, 200, { endpoint });
          } else send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
          return;
        }
        const reportRetry =
          /^\/api\/report-receipts\/([0-9a-f-]{36})\/(retry|reprocess)$/.exec(
            url.pathname,
          );
        if (reportRetry && req.method === 'POST') {
          if (!dependencies?.reports)
            throw new CollectionError('REPORT_UNAVAILABLE');
          send(
            res,
            200,
            await (reportRetry[2] === 'reprocess'
              ? dependencies.reports.reprocess(reportRetry[1])
              : dependencies.reports.retry(reportRetry[1])),
          );
          return;
        }

        const clearSourceWorkspace =
          /^\/api\/sources\/([0-9a-f-]{36})\/workspace$/.exec(url.pathname);
        if (clearSourceWorkspace && req.method === 'DELETE') {
          send(
            res,
            200,
            await (dependencies?.sources
              ? dependencies.sources.clearWorkspace(clearSourceWorkspace[1])
              : engine.clearWorkspace(clearSourceWorkspace[1])),
          );
          return;
        }
        // MCP pairing management ------------------------------------------
        if (url.pathname === '/api/mcp/pair-codes' && req.method === 'POST') {
          if (!dependencies) throw new CollectionError('MCP_UNAVAILABLE');
          send(res, 200, await dependencies.mcp.createPairCode());
          return;
        }
        if (url.pathname === '/api/mcp/clients' && req.method === 'GET') {
          if (!dependencies) throw new CollectionError('MCP_UNAVAILABLE');
          send(res, 200, {
            items: await dependencies.mcp.list(
              pagination(url.searchParams.get('limit'), 50, 200),
              pagination(url.searchParams.get('offset'), 0, 1_000_000),
            ),
          });
          return;
        }
        const mcpClient = /^\/api\/mcp\/clients\/([0-9a-f-]{36})$/.exec(
          url.pathname,
        );
        if (mcpClient && req.method === 'DELETE') {
          if (!dependencies) throw new CollectionError('MCP_UNAVAILABLE');
          await dependencies.mcp.revoke(mcpClient[1]);
          await dependencies.auth.cancelClient(mcpClient[1]);
          await dependencies.browser.closeClient(mcpClient[1]);
          send(res, 200, { revoked: true });
          return;
        }

        // Platform adapters ----------------------------------------------
        if (url.pathname === '/api/platform-adapters' && req.method === 'GET') {
          send(res, 200, { items: await engine.store.listPlatformAdapters() });
          return;
        }
        const adapterMatch =
          /^\/api\/platform-adapters\/([a-z0-9-]{1,64})$/.exec(url.pathname);
        if (adapterMatch) {
          if (req.method === 'GET') {
            const adapter = await engine.store.getPlatformAdapter(
              adapterMatch[1],
            );
            if (!adapter) throw new CollectionError('ADAPTER_NOT_FOUND');
            send(res, 200, adapter);
            return;
          }
          if (req.method === 'PUT') {
            const input = await body(req);
            if (
              !input ||
              typeof input !== 'object' ||
              typeof input.name !== 'string' ||
              typeof input.description !== 'string' ||
              typeof input.code !== 'string'
            )
              throw new CollectionError('INVALID_ADAPTER');
            await engine.store.savePlatformAdapter(adapterMatch[1], input);
            send(res, 200, { saved: true });
            return;
          }
          if (req.method === 'DELETE') {
            const sources = await engine.store.listSources();
            if (
              sources.some((source) =>
                source.code.includes(`@omniweaver/adapters/${adapterMatch[1]}`),
              )
            )
              throw new CollectionError('ADAPTER_IN_USE');
            const deleted = await engine.store.deletePlatformAdapter(
              adapterMatch[1],
            );
            if (!deleted) throw new CollectionError('ADAPTER_NOT_FOUND');
            send(res, 200, { deleted: true });
            return;
          }
          send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
          return;
        }

        if (url.pathname === '/api/auth/sites' && req.method === 'GET') {
          send(res, 200, { items: await authAvailable().auth.sites() });
          return;
        }
        const siteLoginMatch =
          /^\/api\/auth\/sites\/([a-z0-9][a-z0-9_-]{0,127})\/login$/.exec(
            url.pathname,
          );
        if (siteLoginMatch && req.method === 'POST') {
          const input = await body(req);
          send(
            res,
            200,
            await authAvailable().auth.siteLogin(
              siteLoginMatch[1],
              input.method,
              input.label,
              undefined,
              input.templateConnectionId,
            ),
          );
          return;
        }
        const siteSetupMatch =
          /^\/api\/auth\/sites\/([a-z0-9][a-z0-9_-]{0,127})\/setup$/.exec(
            url.pathname,
          );
        if (siteSetupMatch) {
          const auth = authAvailable().auth;
          if (req.method === 'GET')
            send(res, 200, await auth.siteSetup(siteSetupMatch[1]));
          else if (req.method === 'PUT')
            send(
              res,
              200,
              await auth.saveSiteSetup(siteSetupMatch[1], await body(req)),
            );
          else send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
          return;
        }
        if (url.pathname === '/api/auth/drivers' && req.method === 'GET') {
          send(res, 200, { items: await authAvailable().auth.drivers() });
          return;
        }
        const driverMatch =
          /^\/api\/auth\/drivers\/([a-z0-9][a-z0-9_-]{0,127})$/.exec(
            url.pathname,
          );
        if (driverMatch) {
          const auth = authAvailable().auth,
            key = driverMatch[1];
          if (req.method === 'GET') {
            const value = await auth.driver(key);
            if (!value) throw new CollectionError('AUTH_NOT_FOUND');
            send(res, 200, value);
            return;
          }
          if (req.method === 'PUT') {
            send(
              res,
              200,
              await auth.saveDriver({ ...(await body(req)), key }),
            );
            return;
          }
          if (req.method === 'DELETE') {
            await auth.deleteDriver(key);
            send(res, 200, { deleted: true });
            return;
          }
        }
        if (url.pathname === '/api/auth/connections' && req.method === 'POST') {
          send(
            res,
            200,
            await authAvailable().auth.saveConnection(await body(req)),
          );
          return;
        }
        if (url.pathname === '/api/auth/login' && req.method === 'POST') {
          const input = await body(req);
          send(
            res,
            200,
            await authAvailable().auth.startNew(input.connection, input.method),
          );
          return;
        }
        const connectionMatch =
          /^\/api\/auth\/connections\/([a-z0-9][a-z0-9_-]{0,127})$/.exec(
            url.pathname,
          );
        if (connectionMatch) {
          const auth = authAvailable().auth,
            id = connectionMatch[1];
          if (req.method === 'GET') {
            const value = await auth.connection(id);
            if (!value) throw new CollectionError('AUTH_NOT_FOUND');
            send(res, 200, value);
            return;
          }
          if (req.method === 'PATCH') {
            send(
              res,
              200,
              await auth.renameConnection(id, (await body(req)).label),
            );
            return;
          }
          if (req.method === 'PUT') {
            send(
              res,
              200,
              await auth.saveConnection({ ...(await body(req)), id }),
            );
            return;
          }
          if (req.method === 'DELETE') {
            await auth.deleteConnection(id);
            send(res, 200, { deleted: true });
            return;
          }
        }
        const loginMatch =
          /^\/api\/auth\/connections\/([a-z0-9][a-z0-9_-]{0,127})\/login$/.exec(
            url.pathname,
          );
        if (loginMatch && req.method === 'POST') {
          const input = await body(req).catch(() => ({}));
          const method =
            input &&
            typeof input === 'object' &&
            typeof input.method === 'string'
              ? input.method
              : undefined;
          send(
            res,
            200,
            await authAvailable().auth.start(loginMatch[1], method),
          );
          return;
        }
        const sessionSubmit =
          /^\/api\/auth\/sessions\/([0-9a-f-]{36})\/submit$/.exec(url.pathname);
        if (sessionSubmit && req.method === 'POST') {
          send(
            res,
            200,
            await authAvailable().auth.submit(
              sessionSubmit[1],
              await body(req),
            ),
          );
          return;
        }
        const sessionMatch = /^\/api\/auth\/sessions\/([0-9a-f-]{36})$/.exec(
          url.pathname,
        );
        if (sessionMatch) {
          const auth = authAvailable().auth;
          if (req.method === 'GET') {
            const value = auth.getSession(sessionMatch[1]);
            if (!value) throw new CollectionError('LOGIN_SESSION_UNAVAILABLE');
            send(res, 200, value);
            return;
          }
          if (req.method === 'DELETE') {
            send(res, 200, await auth.cancel(sessionMatch[1]));
            return;
          }
          send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
          return;
        }
        const authVerify =
          /^\/api\/auth\/connections\/([a-z0-9][a-z0-9_-]{0,127})\/(verify|refresh)$/.exec(
            url.pathname,
          );
        if (authVerify && req.method === 'POST') {
          const input = (await body(req).catch(() => ({}))) as {
            method?: string;
            data?: Record<string, unknown>;
          };
          send(
            res,
            200,
            authVerify[2] === 'verify'
              ? await authAvailable().auth.verify(authVerify[1], input.method)
              : await authAvailable().auth.refresh(
                  authVerify[1],
                  input.method,
                  input.data as never,
                ),
          );
          return;
        }
        if (url.pathname === '/api/auth/connections' && req.method === 'GET') {
          const groups = await authAvailable().auth.connections();
          const sources = dependencies ? await dependencies.sources.list() : [];
          send(res, 200, {
            items: groups,
            declared: declaredAuth(sources, groups),
          });
          return;
        }
        const authMatch =
          /^\/api\/auth\/connections\/([a-z0-9][a-z0-9_-]{0,127})\/credentials$/.exec(
            url.pathname,
          );
        if (authMatch) {
          const auth = authAvailable().auth;
          const key = authMatch[1];
          if (req.method === 'GET') {
            const value = await auth.connection(key);
            if (!value) throw new CollectionError('AUTH_NOT_FOUND');
            send(res, 200, value);
            return;
          }
          if (req.method === 'PUT') {
            const input = await body(req);
            if (
              !input ||
              typeof input !== 'object' ||
              !input.values ||
              typeof input.values !== 'object' ||
              (input.confirmIdentityReset !== undefined &&
                typeof input.confirmIdentityReset !== 'boolean')
            )
              throw new CollectionError('INVALID_SECRET');
            send(res, 200, {
              connection: await auth.credentialsSet(
                key,
                input.values,
                input.confirmIdentityReset,
              ),
            });
            return;
          }
          if (req.method === 'DELETE') {
            send(res, 200, { connection: await auth.credentialsClear(key) });
            return;
          }
          send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
          return;
        }

        // Settings -------------------------------------------------------
        if (url.pathname === '/api/settings' && req.method === 'GET') {
          send(res, 200, {
            privateNetworkAllowlist:
              await getPrivateNetworkAllowlist(settingsStore),
            proxy: await proxySettings(),
            ...(settingsStore
              ? await (async () => {
                  const state = await getPlatformLanguage(settingsStore);
                  return {
                    language: state.language,
                    languageExplicit: state.explicit,
                    articleTranslation:
                      (await dependencies?.articleTranslations?.getSettings()) ?? {
                        enabled: false,
                        taskId: null,
                      },
                  };
                })()
              : {}),
          });
          return;
        }
        if (
          url.pathname === '/api/settings/private-network-allowlist' &&
          req.method === 'PUT'
        ) {
          if (!settingsStore) throw new CollectionError('SETTINGS_UNAVAILABLE');
          const input = await body(req);
          send(res, 200, {
            rules: await setPrivateNetworkAllowlist(settingsStore, input.rules),
          });
          return;
        }
        if (url.pathname === '/api/settings/language' && req.method === 'PUT') {
          if (!settingsStore) {
            send(res, 503, { error: 'SETTINGS_UNAVAILABLE' });
            return;
          }
          const input = await body(req);
          if (
            !input ||
            typeof input !== 'object' ||
            Array.isArray(input) ||
            !('language' in input)
          )
            throw new CollectionError('INVALID_SETTINGS');
          const language = (input as { language?: unknown }).language;
          if (
            typeof language !== 'string' ||
            !platformLanguages.includes(
              language as (typeof platformLanguages)[number],
            )
          )
            throw new CollectionError('INVALID_LANGUAGE');
          await settingsStore.set(platformLanguageKey, language);
          const state = await getPlatformLanguage(settingsStore);
          send(res, 200, {
            language: state.language,
            languageExplicit: state.explicit,
          });
          return;
        }
        if (
          url.pathname === '/api/settings/translation' &&
          req.method === 'PUT'
        ) {
          if (!dependencies?.articleTranslations) {
            send(res, 503, { error: 'SETTINGS_UNAVAILABLE' });
            return;
          }
          const articleTranslation =
            await dependencies.articleTranslations.configure(await body(req));
          send(res, 200, { articleTranslation });
          return;
        }
        if (
          url.pathname === '/api/settings/llm' ||
          url.pathname === '/api/settings/llm/profiles'
        ) {
          const profiles = url.pathname.endsWith('/profiles');
          if (!llmSettings) {
            send(res, 503, { error: 'SETTINGS_UNAVAILABLE' });
            return;
          }
          if (req.method === 'GET' && !profiles) {
            const llm = await llmSettings.get();
            send(res, 200, {
              llm,
              modelInfo: modelInfo?.peek(llm.model) ?? null,
            });
            return;
          }
          if (req.method === 'PUT') {
            const input = await body(req);
            const result = profiles
              ? await llmSettings.manage(input)
              : { llm: await llmSettings.update(input) };
            const { llm } = result;
            const refresh =
              !profiles &&
              (input as { refreshModelInfo?: unknown })?.refreshModelInfo ===
                true;
            if (!refresh) void modelInfo?.refreshIfStale().catch(() => {});
            const resolved = refresh
              ? await modelInfo
                  ?.resolve(llm.model, { force: true })
                  .catch(() => undefined)
              : modelInfo?.peek(llm.model);
            send(res, 200, { ...result, modelInfo: resolved ?? null });
            return;
          }
          send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
          return;
        }
        if (url.pathname === '/api/settings/llm/model-info') {
          if (!llmSettings) {
            send(res, 503, { error: 'SETTINGS_UNAVAILABLE' });
            return;
          }
          if (req.method !== 'GET') {
            send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
            return;
          }
          // Input-time matching never touches the network: it reads the
          // in-memory catalog (warmed at startup) and only refreshes quietly
          // in the background when the cache went stale.
          const model =
            new URL(req.url ?? '/', 'http://localhost').searchParams.get(
              'model',
            ) ?? '';
          void modelInfo?.refreshIfStale().catch(() => {});
          send(res, 200, {
            modelInfo: modelInfo?.peek(model) ?? null,
          });
          return;
        }
        if (
          url.pathname === '/api/settings/llm/test' ||
          url.pathname === '/api/settings/llm/models'
        ) {
          if (req.method !== 'POST') {
            send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
            return;
          }
          if (!llmSettings) {
            send(res, 503, { error: 'SETTINGS_UNAVAILABLE' });
            return;
          }
          try {
            const input = await body(req);
            send(
              res,
              200,
              await (url.pathname.endsWith('/models')
                ? llmSettings.discover(input)
                : llmSettings.test(input)),
            );
          } catch (error) {
            // Channel problems are actionable configuration facts, not server
            // faults: surface the classified message instead of a generic 500.
            const code =
              error instanceof CollectionError
                ? error.code
                : typeof (error as { code?: unknown }).code === 'string' &&
                    (error as { code: string }).code.startsWith('LLM_')
                  ? (error as { code: string }).code
                  : undefined;
            if (code) {
              send(res, 422, {
                error: code,
                message:
                  error instanceof Error
                    ? error.message
                    : 'LLM channel test failed.',
              });
              return;
            }
            throw error;
          }
          return;
        }
        if (url.pathname === '/api/settings/proxy' && req.method === 'PUT') {
          if (!settingsStore) {
            send(res, 503, { error: 'SETTINGS_UNAVAILABLE' });
            return;
          }
          const input = await body(req);
          if (
            !input ||
            typeof input !== 'object' ||
            Array.isArray(input) ||
            !('proxyUrl' in input)
          )
            throw new CollectionError('INVALID_SETTINGS');
          const value = (input as { proxyUrl?: unknown }).proxyUrl;
          if (value !== null && typeof value !== 'string')
            throw new CollectionError('INVALID_PROXY_URL');
          if (value) {
            try {
              parseProxyUrl(value);
            } catch {
              throw new CollectionError('INVALID_PROXY_URL');
            }
          }
          await settingsStore.set('proxy_url', value || null);
          send(res, 200, { proxy: await proxySettings() });
          return;
        }

        // Global reads ---------------------------------------------------
        if (url.pathname === '/api/templates/rss' && req.method === 'GET') {
          send(res, 200, { code: rssTemplate });
          return;
        }
        if (
          url.pathname === '/api/collector/contract' &&
          req.method === 'GET'
        ) {
          send(res, 200, collectorContract());
          return;
        }
        if (url.pathname === '/api/storage/status' && req.method === 'GET') {
          if (!fallbackSources) throw new CollectionError('STORAGE_UNAVAILABLE');
          send(res, 200, { volume: await fallbackSources.storageStatus() });
          return;
        }
        if (url.pathname === '/api/storage/retention') {
          if (!fallbackSources) throw new CollectionError('STORAGE_UNAVAILABLE');
          const sourceId = url.searchParams.get('sourceId') ?? undefined;
          if (sourceId && !uuidPattern.test(sourceId)) throw new CollectionError('INVALID_ARGUMENT');
          if (req.method === 'GET') {
            send(res, 200, await fallbackSources.retentionSettings(sourceId));
            return;
          }
          if (req.method === 'PUT') {
            const input = await body(req) as { token?: unknown };
            if (typeof input?.token !== 'string') throw new CollectionError('INVALID_ARGUMENT');
            send(res, 200, await fallbackSources.retentionApply(input.token));
            return;
          }
        }
        if (url.pathname === '/api/storage/retention/preview' && req.method === 'POST') {
          if (!fallbackSources) throw new CollectionError('STORAGE_UNAVAILABLE');
          const input = await body(req) as { sourceId?: string; days?: number | null };
          if ((input?.sourceId !== undefined && !uuidPattern.test(input.sourceId)) || input?.days === undefined)
            throw new CollectionError('INVALID_ARGUMENT');
          send(res, 200, await fallbackSources.retentionPreview(input.sourceId, input.days));
          return;
        }
        if (url.pathname === '/api/storage/overview' && req.method === 'GET') {
          if (!fallbackSources) throw new CollectionError('STORAGE_UNAVAILABLE');
          send(res, 200, await fallbackSources.storageOverview());
          return;
        }
        const sourceStorage = /^\/api\/storage\/sources\/([^/]+)$/.exec(url.pathname);
        if (sourceStorage && req.method === 'GET') {
          if (!fallbackSources) throw new CollectionError('STORAGE_UNAVAILABLE');
          if (!uuidPattern.test(sourceStorage[1])) throw new CollectionError('INVALID_ARGUMENT');
          send(res, 200, await fallbackSources.storageDetail(sourceStorage[1]));
          return;
        }
        if (url.pathname.startsWith('/api/ai/usage/') && req.method === 'GET') {
          if (!dependencies?.aiUsage) throw new CollectionError('AI_USAGE_UNAVAILABLE');
          const query = Object.fromEntries(url.searchParams);
          if (url.pathname === '/api/ai/usage/summary') send(res, 200, await dependencies.aiUsage.summary(query));
          else if (url.pathname === '/api/ai/usage/calls') send(res, 200, await dependencies.aiUsage.list(query));
          else throw new CollectionError('NOT_FOUND');
          return;
        }
        if (url.pathname === '/api/overview' && req.method === 'GET') {
          send(res, 200, {
            sources: await sourceList(),
            serverTime: new Date().toISOString(),
          });
          return;
        }
        if (
          url.pathname === '/api/agent/chat/stream' &&
          req.method === 'POST'
        ) {
          if (!dependencies) throw new CollectionError('AGENT_UNAVAILABLE');
          const input = (await body(req)) as {
            message: string;
            conversationId?: string;
            retry?: boolean;
          };
          const controller = new AbortController();
          const abort = () => {
            if (!res.writableEnded) controller.abort();
          };
          res.on('close', abort);
          try {
            await dependencies.agent.stream(input, res, controller.signal);
          } catch (error) {
            if (!res.headersSent) {
              send(res, error instanceof CollectionError ? 400 : 500, {
                error:
                  error instanceof CollectionError
                    ? error.code
                    : 'AGENT_FAILED',
                message:
                  error instanceof CollectionError
                    ? error.message
                    : 'AI 请求失败',
              });
            } else if (!res.writableEnded) {
              res.end();
            }
          } finally {
            res.removeListener('close', abort);
          }
          return;
        }
        if (url.pathname === '/api/agent/chat' && req.method === 'POST') {
          if (!dependencies) throw new CollectionError('AGENT_UNAVAILABLE');
          send(res, 200, await dependencies.agent.chat(await body(req)));
          return;
        }
        if (
          (url.pathname === '/api/agent/conversations' ||
            url.pathname === '/api/conversations') &&
          req.method === 'GET'
        ) {
          if (!dependencies) throw new CollectionError('AGENT_UNAVAILABLE');
          const sourceId = url.searchParams.get('sourceId') ?? undefined;
          const status = url.searchParams.get('status') ?? undefined;
          const kind = url.searchParams.get('kind') ?? undefined;
          send(res, 200, {
            items: await dependencies.conversations.list({
              sourceId,
              status,
              kind,
              repairOutcome: url.searchParams.get('repairOutcome') ?? undefined,
              query: url.searchParams.get('q')?.trim().slice(0, 200),
              limit: pagination(url.searchParams.get('limit'), 50, 200),
              offset: pagination(url.searchParams.get('offset'), 0, 1_000_000),
            }),
          });
          return;
        }
        const agentConversation =
          /^\/api\/agent\/conversations\/([0-9a-f-]{36})$/.exec(url.pathname);
        if (agentConversation && req.method === 'DELETE') {
          if (!dependencies) throw new CollectionError('AGENT_UNAVAILABLE');
          const deleted = await dependencies.conversations.delete(
            agentConversation[1],
          );
          if (!deleted) throw new CollectionError('CONVERSATION_NOT_FOUND');
          send(res, 200, { deleted: true });
          return;
        }
        if (agentConversation && req.method === 'GET') {
          if (!dependencies) throw new CollectionError('AGENT_UNAVAILABLE');
          const value = await dependencies.conversations.get(
            agentConversation[1],
            pagination(url.searchParams.get('limit'), 100, 200),
            pagination(url.searchParams.get('offset'), 0, 1_000_000),
          );
          if (!value) throw new CollectionError('CONVERSATION_NOT_FOUND');
          send(res, 200, value);
          return;
        }
        if (url.pathname === '/api/conversations' && req.method === 'GET') {
          if (!dependencies) throw new CollectionError('MCP_UNAVAILABLE');
          const sourceId = url.searchParams.get('sourceId') ?? undefined;
          const status = url.searchParams.get('status') ?? undefined;
          const kind = url.searchParams.get('kind') ?? undefined;
          send(res, 200, {
            items: await dependencies.conversations.list({
              sourceId,
              status,
              kind,
              limit: pagination(url.searchParams.get('limit'), 50, 200),
              offset: pagination(url.searchParams.get('offset'), 0, 1_000_000),
            }),
          });
          return;
        }
        const conversationMatch =
          /^\/api\/conversations\/([0-9a-f-]{36})$/.exec(url.pathname);
        if (conversationMatch && req.method === 'GET') {
          if (!dependencies) throw new CollectionError('MCP_UNAVAILABLE');
          const value = await dependencies.conversations.get(
            conversationMatch[1],
            pagination(url.searchParams.get('limit'), 100, 200),
            pagination(url.searchParams.get('offset'), 0, 1_000_000),
          );
          if (!value) throw new CollectionError('CONVERSATION_NOT_FOUND');
          send(res, 200, value);
          return;
        }
        const runMatch = /^\/api\/runs\/([0-9a-f-]{36})$/.exec(url.pathname);
        if (runMatch && req.method === 'GET') {
          const value = await engine.store.getRun(runMatch[1]);
          if (!value) throw new CollectionError('RUN_NOT_FOUND');
          send(res, 200, value);
          return;
        }
        const itemBody = /^\/api\/items\/([0-9a-f-]{36})\/body$/.exec(
          url.pathname,
        );
        if (itemBody && req.method === 'GET') {
          const value = await engine.store.getItem(itemBody[1]);
          if (!value) throw new CollectionError('ITEM_NOT_FOUND');
          const text = value.contentHtml ?? value.content ?? '';
          res.writeHead(200, {
            'content-type': value.contentHtml
              ? 'text/html; charset=utf-8'
              : 'text/plain; charset=utf-8',
            'cache-control': 'private, max-age=300',
            'x-content-type-options': 'nosniff',
          });
          res.end(text);
          return;
        }
        const mediaMatch = /^\/api\/items\/([0-9a-f-]{36})\/media$/.exec(
          url.pathname,
        );
        if (mediaMatch && req.method === 'GET') {
          const item = fallbackSources
            ? await fallbackSources.getItem(mediaMatch[1])
            : await engine.store.getItem(mediaMatch[1]);
          if (!item) throw new CollectionError('ITEM_NOT_FOUND');
          send(res, 200, itemMedia(item));
          return;
        }
        const deletionPreview = /^\/api\/items\/([^/]+)\/deletion-preview$/.exec(url.pathname);
        if (deletionPreview && req.method === 'GET') {
          if (!fallbackSources) throw new CollectionError('STORAGE_UNAVAILABLE');
          if (!uuidPattern.test(deletionPreview[1])) throw new CollectionError('INVALID_ARGUMENT');
          send(res, 200, await fallbackSources.previewItemDeletion(deletionPreview[1]));
          return;
        }
        const itemMatch = /^\/api\/items\/([0-9a-f-]{36})$/.exec(url.pathname);
        if (itemMatch && req.method === 'DELETE' && fallbackSources) {
          if (!uuidPattern.test(itemMatch[1]))
            throw new CollectionError('INVALID_ARGUMENT');
          const contentHash = url.searchParams.get('contentHash');
          const mediaBytes = url.searchParams.get('mediaBytes');
          if (contentHash !== null || mediaBytes !== null) {
            if (!contentHash || !/^[0-9a-f]{64}$/.test(contentHash) ||
                mediaBytes === null || !/^\d+$/.test(mediaBytes) ||
                !Number.isSafeInteger(Number(mediaBytes)))
              throw new CollectionError('INVALID_ARGUMENT');
            send(res, 200, await fallbackSources.deleteItem(itemMatch[1], { contentHash, mediaBytes: Number(mediaBytes) }));
          } else {
            send(res, 200, await fallbackSources.deleteItem(itemMatch[1]));
          }
          return;
        }
        if (itemMatch && req.method === 'GET') {
          const value = fallbackSources
            ? await fallbackSources.getItem(itemMatch[1])
            : await engine.store.getItem(itemMatch[1]);
          if (!value) throw new CollectionError('ITEM_NOT_FOUND');
          send(res, 200, value);
          return;
        }
        const repairMatch = /^\/api\/repairs\/([0-9a-f-]{36})$/.exec(
          url.pathname,
        );
        if (repairMatch && req.method === 'GET') {
          const value = await repairGet(repairMatch[1]);
          if (!value) throw new CollectionError('REPAIR_RESULT_UNAVAILABLE');
          send(res, 200, value);
          return;
        }

        if (url.pathname === '/api/sources/preview' && req.method === 'POST') {
          send(
            res,
            200,
            await sourcePreview(await body(req), controller.signal),
          );
          return;
        }
        const temporaryAssetMatch =
          /^\/api\/assets\/temporary\/([0-9a-f-]{36})$/.exec(url.pathname);
        if (temporaryAssetMatch) {
          if (req.method !== 'GET') {
            send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
            return;
          }
          if (!dependencies) {
            send(res, 503, { error: 'ASSETS_UNAVAILABLE' });
            return;
          }
          const found = await dependencies.temporaryAssets.get(
            temporaryAssetMatch[1],
          );
          if (!found) throw new CollectionError('ASSET_NOT_FOUND');
          res.writeHead(200, {
            'content-type': found.asset.contentType,
            'content-length': found.body.length,
            'cache-control': 'private, max-age=60',
            'x-content-type-options': 'nosniff',
            'content-disposition': /^image\//.test(found.asset.contentType)
              ? 'inline'
              : 'attachment',
          });
          res.end(found.body);
          return;
        }
        const iconMatch = /^\/api\/sources\/([0-9a-f-]{36})\/icon$/.exec(
          url.pathname,
        );
        const authIconMatch =
          /^\/api\/auth\/sites\/([a-z0-9][a-z0-9_-]{0,127})\/icon$/.exec(
            url.pathname,
          );
        if (iconMatch || authIconMatch) {
          if (req.method !== 'GET') {
            send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
            return;
          }
          const source = iconMatch
            ? await engine.store.getSource(iconMatch[1])
            : undefined;
          const icon = authIconMatch
            ? await dependencies?.authSiteIcon?.(authIconMatch[1])
            : source
              ? await dependencies?.sourceIcon?.(source)
              : undefined;
          if (!icon) {
            send(res, 404, {
              error:
                authIconMatch || source ? 'ICON_NOT_FOUND' : 'SOURCE_NOT_FOUND',
            });
            return;
          }
          res.writeHead(200, {
            'content-type': icon.contentType,
            'content-length': icon.body.length,
            'cache-control': 'private, max-age=86400',
            'x-content-type-options': 'nosniff',
            'content-security-policy':
              "default-src 'none'; style-src 'unsafe-inline'; sandbox",
          });
          res.end(icon.body);
          return;
        }
        const assetMatch = /^\/api\/assets\/([a-f0-9]{64})$/.exec(url.pathname);
        if (assetMatch) {
          if (req.method !== 'GET') {
            send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
            return;
          }
          const id = assetMatch[1];
          const meta = assets?.open ? await assets.metadata?.(id) : undefined;
          if (meta && assets?.open) {
            const header = req.headers.range;
            const match = header ? /^bytes=(\d*)-(\d*)$/.exec(header) : null;
            let range: { start: number; end: number } | undefined;
            if (header) {
              const suffix = match?.[1] === '' ? Number(match[2]) : undefined;
              const start =
                suffix === undefined
                  ? Number(match?.[1])
                  : Math.max(0, meta.bytes - suffix);
              const end = Math.min(
                meta.bytes - 1,
                suffix !== undefined || !match?.[2]
                  ? meta.bytes - 1
                  : Number(match[2]),
              );
              if (
                !match ||
                (!match[1] && !match[2]) ||
                !Number.isSafeInteger(start) ||
                !Number.isSafeInteger(end) ||
                start > end ||
                end < 0
              ) {
                res.writeHead(416, {
                  'content-range': `bytes */${meta.bytes}`,
                });
                res.end();
                return;
              }
              range = { start, end };
            }
            const file = await assets.open(id, range);
            if (!file) throw new CollectionError('ASSET_NOT_FOUND');
            const inline =
              /^(video|audio)\//.test(meta.contentType) ||
              /^image\/(?!svg)/.test(meta.contentType);
            res.writeHead(range ? 206 : 200, {
              'content-type': meta.contentType,
              'content-length': range
                ? range.end - range.start + 1
                : meta.bytes,
              'accept-ranges': 'bytes',
              ...(range
                ? {
                    'content-range': `bytes ${range.start}-${range.end}/${meta.bytes}`,
                  }
                : {}),
              'cache-control': 'private, max-age=31536000, immutable',
              'x-content-type-options': 'nosniff',
              'content-disposition': inline ? 'inline' : 'attachment',
            });
            await pipeline(file.body, res);
            return;
          }
          const permanent = await assets?.get(id);
          const found =
            permanent ?? (await dependencies?.previewAssets?.get(id));
          if (!found) {
            send(res, 404, { error: 'ASSET_NOT_FOUND' });
            return;
          }
          const inline =
            /^(video|audio)\//.test(found.asset.contentType) ||
            /^image\/(?!svg)/.test(found.asset.contentType);
          res.writeHead(200, {
            'content-type': found.asset.contentType,
            'content-length': found.body.length,
            'cache-control': permanent
              ? 'private, max-age=31536000, immutable'
              : 'private, max-age=60',
            'x-content-type-options': 'nosniff',
            'content-disposition': inline ? 'inline' : 'attachment',
          });
          res.end(found.body);
          return;
        }
        if (url.pathname === '/api/sources') {
          if (req.method === 'GET') {
            send(res, 200, await sourceList());
            return;
          }
          if (req.method === 'POST') {
            send(res, 201, await sourceCreate(await body(req)));
            return;
          }
        }
        const secretMatch =
          /^\/api\/sources\/([0-9a-f-]{36})\/secrets(?:\/([a-z0-9][a-z0-9_.-]{0,127}))?$/.exec(
            url.pathname,
          );
        if (secretMatch) {
          const [, sourceId, name] = secretMatch;
          if (!(await engine.store.getSource(sourceId)))
            throw new CollectionError('SOURCE_NOT_FOUND');
          if (!secretStore) {
            send(res, 503, { error: 'SECRETS_UNAVAILABLE' });
            return;
          }
          if (req.method === 'GET' && !name) {
            send(res, 200, { names: await secretStore.list(sourceId) });
            return;
          }
          if (req.method === 'PUT' && !name) {
            const input = await body(req);
            if (
              !input ||
              typeof input !== 'object' ||
              Array.isArray(input) ||
              typeof input.values !== 'object' ||
              input.values === null
            )
              throw new CollectionError('INVALID_SECRET');
            const names = await secretStore.set(sourceId, input.values);
            send(res, 200, { names });
            return;
          }
          if (req.method === 'DELETE' && name) {
            await secretStore.remove(sourceId, name);
            const names = await secretStore.list(sourceId);
            send(res, 200, { names });
            return;
          }
          send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
          return;
        }
        const sourceConfig = /^\/api\/sources\/([0-9a-f-]{36})\/config$/.exec(
          url.pathname,
        );
        if (sourceConfig && req.method === 'PUT') {
          if (!fallbackSources)
            throw new CollectionError('SOURCE_CONFIG_UNAVAILABLE');
          const input = await body(req);
          if (!input || typeof input !== 'object' || !input.config)
            throw new CollectionError('INVALID_ARGUMENT');
          send(
            res,
            200,
            await fallbackSources.updateConfig(sourceConfig[1], input.config),
          );
          return;
        }
        const upload =
          /^\/api\/sources\/([0-9a-f-]{36})\/assets\/([0-9a-f]{64})$/.exec(
            url.pathname,
          );
        if (upload && req.method === 'PUT' && fallbackSources) {
          if (Number(req.headers['content-length']) > 1024 * 1024 * 1024)
            throw new CollectionError('BODY_TOO_LARGE');
          send(
            res,
            201,
            await fallbackSources.uploadAsset(upload[1], {
              body: req,
              expectedHash: upload[2],
              contentType:
                req.headers['content-type'] ?? 'application/octet-stream',
            }),
          );
          return;
        }
        const match =
          /^\/api\/sources\/([0-9a-f-]{36})(?:\/(run|runs|items|preview|repairs|repair|import|item-exclusions))?$/.exec(
            url.pathname,
          );
        if (!match || !uuidPattern.test(match[1])) {
          send(res, 404, { error: 'NOT_FOUND' });
          return;
        }
        const [, id, action] = match;
        if (!(await engine.store.getSource(id)))
          throw new CollectionError('SOURCE_NOT_FOUND');
        if (action === 'item-exclusions' && fallbackSources) {
          if (req.method === 'GET') {
            send(res, 200, await fallbackSources.listItemExclusions(
              id,
              pagination(url.searchParams.get('limit'), 50, 200),
              pagination(url.searchParams.get('offset'), 0, 1_000_000),
            ));
            return;
          }
          if (req.method === 'DELETE') {
            const input = await body(req);
            send(res, 200, await fallbackSources.removeItemExclusion(id, input?.externalId));
            return;
          }
        }
        if (action === 'import' && req.method === 'POST' && fallbackSources) {
          const input = await body(req, 2 * 1024 * 1024);
          send(
            res,
            200,
            await fallbackSources.importItems(
              id,
              input?.items,
              controller.signal,
            ),
          );
          return;
        }
        if (!action && req.method === 'GET') {
          send(res, 200, await sourceGet(id, true));
          return;
        }
        if (!action && req.method === 'DELETE') {
          if (fallbackSources) send(res, 200, await fallbackSources.delete(id));
          else if (!(await engine.deleteSource(id)))
            throw new CollectionError('SOURCE_NOT_FOUND');
          else send(res, 200, { deleted: true });
          return;
        }
        if (!action && req.method === 'PUT') {
          send(res, 200, await sourceUpdate(id, await body(req)));
          return;
        }
        if (action === 'preview' && req.method === 'POST') {
          send(
            res,
            200,
            await sourcePreview(await body(req), controller.signal, id),
          );
          return;
        }
        if (action === 'run' && req.method === 'POST') {
          send(res, 200, await sourceRun(id, controller.signal));
          return;
        }
        if (action === 'repairs' && req.method === 'GET') {
          send(
            res,
            200,
            await sourceRepairs(
              id,
              pagination(url.searchParams.get('limit'), 50, 200),
            ),
          );
          return;
        }
        if (action === 'repair' && req.method === 'POST') {
          const started = await sourceRepair(id);
          send(res, 200, {
            started: true,
            repairId: started.id,
            conversationId: started.conversationId,
          });
          return;
        }
        if (action === 'runs' && req.method === 'GET') {
          send(
            res,
            200,
            await sourceRuns(
              id,
              pagination(url.searchParams.get('limit'), 50, 200),
            ),
          );
          return;
        }
        if (action === 'items' && req.method === 'GET') {
          send(
            res,
            200,
            await sourceItems(
              id,
              pagination(url.searchParams.get('limit'), 50, 200),
              pagination(url.searchParams.get('offset'), 0, 1_000_000),
            ),
          );
          return;
        }
        send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      } catch (error) {
        if (res.destroyed) return;
        if (error instanceof CollectionError) {
          if (
            error.code.startsWith('SANDBOX_') ||
            error.code === 'EXECUTION_CANCELLED' ||
            error.code === 'CALL_LIMIT'
          ) {
            send(res, 422, {
              error: 'PREVIEW_FAILED',
              message: formatFailure(error),
            });
            return;
          }
          const status =
            reportErrorStatuses.get(error.code) ??
            researchErrorStatuses.get(error.code) ??
            topicErrorStatuses.get(error.code) ??
            (error.code === 'TASK_NOT_FOUND' ||
            error.code === 'TASK_RUN_NOT_FOUND' ||
            error.code === 'TASK_MCP_NOT_FOUND'
              ? 404
              : [
                    'TASK_BUSY',
                    'TASK_REVISION_CONFLICT',
                    'TASK_CAPACITY',
                    'TASK_NO_ITEMS',
                    'RESOURCE_BUSY',
                  ].includes(error.code)
                ? 409
                : ['TASK_UNAVAILABLE', 'TASK_MCP_UNAVAILABLE'].includes(
                      error.code,
                    )
                  ? 503
                  : error.code === 'SOURCE_NOT_FOUND' ||
                      error.code === 'AUTH_NOT_FOUND' ||
                      error.code === 'AUTH_NOT_FOUND' ||
                      error.code === 'LOGIN_SESSION_UNAVAILABLE' ||
                      error.code === 'REPAIR_RESULT_UNAVAILABLE' ||
                      error.code === 'CONVERSATION_NOT_FOUND' ||
                      error.code === 'LLM_PROFILE_NOT_FOUND' ||
                      error.code === 'RUN_NOT_FOUND' ||
                      error.code === 'ITEM_NOT_FOUND'
                    ? 404
                    : [
                          'SOURCE_BUSY',
                          'REPAIR_BUSY',
                          'CONVERSATION_BUSY',
                          'EXECUTION_LIMIT',
                          'AUTH_BUSY',
                          'INTERACTION_STALE',
                          'INPUT_CONFLICT',
                          'DRIVER_IN_USE',
                          'BINDING_IN_USE',
                          'REPAIR_NOT_ELIGIBLE',
                          'AUTH_LIMIT',
                        ].includes(error.code)
                      ? 409
                      : ['BODY_TOO_LARGE', 'ASSET_TOO_LARGE'].includes(
                            error.code,
                          )
                        ? 413
                        : error.code === 'MCP_UNAVAILABLE' ||
                            error.code === 'AUTH_UNAVAILABLE' ||
                            error.code === 'REPAIR_UNAVAILABLE'
                          ? 503
                          : 400);
          if (error.code === 'REPORT_METHOD_NOT_ALLOWED')
            res.setHeader('allow', 'POST');
          send(res, status, { error: error.code, message: error.message });
        } else if (error instanceof Error && error.name === 'ZodError') {
          send(res, 400, { error: 'INVALID_SOURCE', message: error.message });
        } else if (error instanceof Error) {
          // Host ability and guest failures share one code space; no regex lists.
          const failure = toCollectionError(error);
          const code = failure.code;
          if (code === 'INVALID_SECRET' || code.startsWith('SECRET_')) {
            send(res, 400, { error: code });
          } else if (
            code === 'TYPE_ERROR' ||
            code === 'IMPORT_DENIED' ||
            code === 'ENTRY_INVALID' ||
            code === 'SOURCE_LIMIT' ||
            code === 'ADAPTER_NOT_FOUND' ||
            code.startsWith('PROXY_')
          ) {
            send(res, 400, {
              error: 'INVALID_CODE',
              message: formatFailure(failure),
            });
          } else if (
            code.startsWith('SANDBOX_') ||
            code === 'EXECUTION_CANCELLED' ||
            code === 'CALL_LIMIT'
          ) {
            send(res, 422, {
              error: 'PREVIEW_FAILED',
              message: formatFailure(failure),
            });
          } else {
            onError(error);
            send(res, 500, { error: 'REQUEST_FAILED' });
          }
        } else {
          onError(error);
          send(res, 500, { error: 'REQUEST_FAILED' });
        }
      }
    },
  );
}
