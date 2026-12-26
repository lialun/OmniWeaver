import type { Json, AppContext } from '@omniweaver/sdk';

export type BrowserProvider = 'obscura' | 'chrome' | 'cdp';

export function isBrowserProvider(v: unknown): v is BrowserProvider {
  return v === 'obscura' || v === 'chrome' || v === 'cdp';
}

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  expires?: number;
}

export type ContentKind = 'document' | 'message' | 'record';

export type EnrichStatus = 'listed' | 'ready' | 'failed';

export type ListPageEmit = (
  items: CollectedItemInput[],
  nextCursor?: Record<string, Json>,
) => Promise<void>;

export type IngestErrorKind = 'auth' | 'rate_limit' | 'hard_block' | 'config' | 'parse' | 'upstream';

export interface ItemViewMetric {
  label: string;
  value: string;
  tone?: 'neutral' | 'positive' | 'negative';
}

export interface ItemViewReply {
  author?: string;
  text: string;
  url?: string;
}

export interface ItemViewMedia {
  type: 'video' | 'audio' | 'image';
  url: string;
  relPath?: string;
  caption?: string;
}

export interface ItemViewSection {
  id: string;
  title: string;
  body: string;
  format: 'text' | 'markdown' | 'html';
  defaultOpen?: boolean;
}

export interface ItemViewField {
  label: string;
  value: string;
  url?: string;
}

export interface ItemViewDetail {
  adapterId?: string;
  title?: string;
}

export interface ItemViewSpec {
  metrics?: ItemViewMetric[];
  reply?: ItemViewReply;
  tags?: string[];
  media?: ItemViewMedia[];
  sections?: ItemViewSection[];
  fields?: ItemViewField[];
  detailView?: ItemViewDetail;
}

export interface IngestSourceConfig {
  source_id: string;
  name: string;
  type: string;
  content_kind: ContentKind;
  adapter_id: string | null;
  url: string;
  config_json: Record<string, Json>;
  use_proxy: boolean;
  browser_provider: string | null;
  allow_anonymous?: boolean;
  auth_mode?: 'anonymous' | 'pool' | 'pinned';
  auth_site_key?: string | null;
  auth_connection_id: string | null;
  cursor_json: Record<string, Json>;
}

export interface CollectedItemInput {
  externalId: string;
  contentKind?: ContentKind;
  title?: string | null;
  author?: string | null;
  url?: string | null;
  summary?: string | null;
  contentText?: string | null;
  contentHtml?: string | null;
  attachments?: Array<Record<string, Json>> | null;
  extra?: Record<string, Json> | null;
  /** Optional volatile engagement/ranking/telemetry metrics (updated in DB silently without re-triggering downstream content pipelines). */
  metrics?: Record<string, Json> | null;
  publishedAt?: string | null;
}

export interface ListResult {
  items: CollectedItemInput[];
  cursor?: Record<string, Json>;
  /** Optional pagination indicator: true when more pages remain via cursor. */
  hasMore?: boolean;
}

export interface EnrichResult {
  item?: Partial<CollectedItemInput>;
  /** Set false if enrichment could not obtain complete content (item increments enrich_attempts and transitions listed -> failed after max attempts). */
  complete?: boolean;
  /** Set true when detail inspection confirms the listed stub has no accessible content (e.g. empty/paywalled body), tombstoning it without emitting ingest.item.ready. */
  drop?: boolean;
  reason?: string;
}

export interface ArchivedAsset {
  relPath: string;
  url: string;
  contentType: string;
  bytes: number;
}

export interface IngestHostHooks {
  storeAsset(input: {
    sha256: string;
    ext: string;
    contentType: string;
    bytes: number;
    buffer: Uint8Array;
    sourceId?: string;
    publishedAt?: string;
    sourceUrl?: string;
  }): Promise<ArchivedAsset>;
  absorbCookies(connectionId: string, setCookies: string[]): Promise<void>;
  getCredentials(connectionId: string): Promise<Record<string, Json>>;
  lookupItems(sourceId: string, externalIds: string[]): Promise<ExistingItemSnapshot[]>;
  fetchViaBrowser(
    ctx: AppContext,
    options: {
      provider: BrowserProvider;
      url: string;
      useProxy?: boolean;
      cookies?: BrowserCookie[];
      authConnectionId?: string | null;
      timeoutMs?: number;
    },
  ): Promise<string>;
}

export interface ExistingItemSnapshot {
  external_id: string;
  enrich_status?: EnrichStatus;
  title: string | null;
  summary: string | null;
  content_text: string | null;
  content_html: string | null;
  attachments_json: Array<Record<string, Json>> | null;
  extra_json: Record<string, Json> | null;
  published_at: string | null;
}

export interface StreamEmitResult {
  fetched: number;
  inserted: number;
  updated: number;
}

export interface StreamSnapshot {
  connected: boolean;
  everConnected: boolean;
  messageCount: number;
  emittedCount: number;
  heartbeatCount: number;
  errorCount: number;
  protocolErrorCount: number;
  consecutiveProtocolErrors: number;
  consecutiveFailures: number;
  totalReconnects: number;
  lastMessageAt: string | null;
  lastError: string | null;
  detail: string | null;
  extra: Record<string, Json>;
}

export interface StreamContextInput {
  source: IngestSourceConfig;
  config: Record<string, Json>;
  credentials: Record<string, Json>;
  cursor: Record<string, Json>;
  signal: AbortSignal;
  emit: (items: CollectedItemInput[], nextCursor?: Record<string, Json>) => Promise<StreamEmitResult>;
  updateStatus?: (patch: {
    connected?: boolean;
    detail?: string | null;
    lastMessageAt?: string | null;
    lastError?: string | null;
    reconnects?: number;
    extra?: Record<string, Json>;
  }) => void;
}

export interface WebSocketMessageHelpers {
  send: (payload: Uint8Array | string) => void;
  recordProtocolError: (reason: string, err: unknown) => boolean;
  resetProtocolErrors: () => void;
  markHeartbeat: () => void;
  setExtra: (extra: Record<string, Json>) => void;
  getSnapshot: () => StreamSnapshot;
}

export interface WebSocketStreamOptions {
  name: string;
  url?: string;
  getUrl?: () => string | Promise<string>;
  headers?: Record<string, string>;
  getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  useProxy?: boolean;
  signal: AbortSignal;
  heartbeatIntervalSeconds?: number;
  heartbeatTimeoutSeconds?: number;
  protocolErrorThreshold?: number;
  reconnect?: {
    initialDelaySeconds?: number;
    maxDelaySeconds?: number;
    backoffFactor?: number;
  };
  afterConnect?: (helpers: WebSocketMessageHelpers) => void | Promise<void>;
  sendHeartbeat?: (helpers: WebSocketMessageHelpers) => void | Promise<void>;
  onMessage: (message: Uint8Array | string, helpers: WebSocketMessageHelpers) => void | Promise<void>;
  onStatusChange?: (snapshot: StreamSnapshot) => void;
}

export type AdapterBrowserCapability = 'none' | 'optional' | 'required';

export type AdapterPaginationCapability = 'cursor' | 'scroll' | 'none';

export interface AdapterCapabilities {
  /** 'none' (pure HTTP/API/WS), 'optional' (supports both HTTP & browser), or 'required' (browser only). */
  browser?: AdapterBrowserCapability;
  /** 'cursor' (API cursor/page pagination), 'scroll' (single-session browser scrolling with emitPage), or 'none' (single-page/feed). */
  pagination?: AdapterPaginationCapability;
  /** Populated dynamically by host when returning source metadata. */
  hasEnrich?: boolean;
}

export interface SettingCondition {
  field: string;
  equals?: unknown;
  notEquals?: unknown;
  in?: unknown[];
}

interface SourceSettingFieldBase {
  key: string;
  label: string;
  description?: string;
  visibleWhen?: SettingCondition | SettingCondition[];
  disabledWhen?: SettingCondition | SettingCondition[];
  advanced?: boolean;
}

export type SourceSettingField =
  | (SourceSettingFieldBase & {
      kind: 'number';
      min?: number;
      max?: number;
      step?: number;
      unit?: string;
      /** Multiplier from UI display value to stored config_json value (e.g. 60 for seconds shown in minutes). */
      scale?: number;
      presets?: Array<{ value: number; label: string }>;
      defaultValue?: number;
    })
  | (SourceSettingFieldBase & {
      kind: 'duration';
      /** Stored value is in seconds. */
      min?: number;
      max?: number;
      units?: Array<'sec' | 'min' | 'hour' | 'day'>;
      presets?: Array<{ value: number; label: string }>;
      defaultValue?: number;
    })
  | (SourceSettingFieldBase & {
      kind: 'toggle';
      defaultValue?: boolean;
    })
  | (SourceSettingFieldBase & {
      kind: 'select' | 'segmented';
      options: Array<{ value: string; label: string; description?: string; disabled?: boolean }>;
      defaultValue?: string;
    })
  | (SourceSettingFieldBase & {
      kind: 'text';
      placeholder?: string;
      defaultValue?: string;
    });

export interface AdapterDescriptor {
  capabilities?: AdapterCapabilities;
  settingsSchema?: SourceSettingField[];
}

