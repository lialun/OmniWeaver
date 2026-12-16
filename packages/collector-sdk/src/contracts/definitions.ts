export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type ContentKind = 'document' | 'message' | 'record';
export interface ContentAttachment {
  /** Locally archived SHA-256 asset ID; never a filesystem path or remote URL. */
  assetId: string;
  name?: string;
  contentType?: string;
  bytes?: number;
}
export interface MessageMetadata {
  senderId?: string;
  avatarAssetId?: string;
  conversationId?: string;
  conversationName?: string;
  threadId?: string;
  replyTo?: { externalId?: string; author?: string; content?: string };
  deleted?: boolean;
}
export interface CollectedItem {
  /** Optional per-item override of the source's default content kind. */
  contentKind?: ContentKind;
  /** author is the sender's display name; senderId must not impersonate a name. */
  message?: MessageMetadata;
  attachments?: ContentAttachment[];
  externalId: string;
  title?: string;
  author?: string;
  url?: string;
  /** Source-provided abstract. Do not put a summary in content or invent missing text. */
  summary?: string;
  /** Plain text. HTML from a source must not be rendered as trusted markup. */
  content?: string;
  /** Source-provided rich HTML for the full content. Untrusted: sanitize before rendering. */
  contentHtml?: string;
  publishedAt?: string;
  updatedAt?: string;
  extra?: Record<string, JsonValue>;
}
/** External report parsing uses the same managed asset capability as collectors. */
export interface ReportContext {
  /** Decoded JSON value or UTF-8 text from the sender. */
  body: JsonValue;
  /** Present for new receipts and raw-request previews. */
  request?: ReportRequest;
  assets: CollectorContext['assets'];
}
export interface ReportRequest {
  /** Absent on receipts captured before dynamic HTTP handling. */
  method?: string;
  /** Original query string without the leading question mark. */
  queryString?: string;
  contentEncoding?: string;
  /** Present when the request is encoded or cannot be represented as UTF-8 text. */
  bodyBase64?: string;
  /** Exact UTF-8 request text, before JSON decoding. */
  rawText: string;
  contentType: string | null;
  /** Only configured, non-credential headers. Names are lowercase. */
  headers: Readonly<Record<string, string>>;
}
export interface ReportResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  bodyBase64?: string;
}
/** Dynamic HTTP handlers may reply, produce items, or do both. */
export interface ReportResult {
  items?: CollectedItem[];
  response?: ReportResponse;
}
/** Previous collected data, not code versions. No installation-specific database IDs. */
export interface HistoryItem extends CollectedItem {
  firstSeenAt: string;
  lastSeenAt: string;
  contentHash: string;
}
export interface HistoryRecentOptions {
  /** 1..200; default 50. Ordered by firstSeenAt descending. */
  limit?: number;
}

export interface HttpRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  /** Host-managed secret injected as a request header; never passed to collector code. */
  credential?: {
    /** Secret name created through the source credentials API. */
    name: string;
    /** Header name, default authorization. */
    header?: string;
    /** Value prefix, default "Bearer ". */
    prefix?: string;
  };
  /** Raw request body. Do not combine with json or form. */
  body?: string;
  /** Serialized as JSON and sent with content-type application/json. */
  json?: JsonValue;
  /** Serialized as application/x-www-form-urlencoded. */
  form?: Record<string, string>;
  /** Response charset such as utf-8, gbk or big5. Defaults to HTTP/meta detection. */
  encoding?: string;
  /** Upper bound for this response. The host still applies its own limit. */
  maxBytes?: number;
  /** Upper bound for this request. The host still applies its own limit. */
  timeoutMs?: number;
  /** Lower redirect ceiling for this request; 0 refuses redirects. Cannot raise the host limit. */
  maxRedirects?: number;
}
export interface HttpFetchOptions {
  headers?: Record<string, string>;
  encoding?: string;
  maxBytes?: number;
  timeoutMs?: number;
}
export interface RssReadOptions extends HttpFetchOptions {
  /** Read the first N entries in publisher order, including from large feeds. */
  limit?: number;
}
export interface HttpRequestInput extends HttpFetchOptions {
  url: string;
  method?: HttpRequestOptions['method'];
  credential?: HttpRequestOptions['credential'];
  maxRedirects?: HttpRequestOptions['maxRedirects'];
  body?: string;
  json?: JsonValue;
  form?: Record<string, string>;
}
export interface HttpResponse {
  status: number;
  /** Lower-cased response headers. Set-Cookie is applied to the source cookie jar. */
  headers: Record<string, string>;
  /** Final URL after redirects. */
  url: string;
  text: string;
}

export interface HtmlFieldOptions {
  /** Selector relative to the row. Omit to use the row element itself. */
  selector?: string;
  /** Read an attribute such as href or src. */
  attr?: string;
  /** Read text content. Default when neither attr nor html is set. */
  text?: boolean;
  /** Read inner HTML. */
  html?: boolean;
  /** Trim whitespace. Defaults to true. */
  trim?: boolean;
}
export type HtmlField = string | HtmlFieldOptions;
export interface HtmlQueryOptions {
  /** Row selector. Omit to use the document root as one row. */
  selector?: string;
  /** Maximum rows, default 100, host maximum 1000. */
  limit?: number;
  fields: Record<string, HtmlField>;
  /** Resolve href/src attributes against this URL. */
  baseUrl?: string;
}

export interface AssetDownloadOptions {
  headers?: Record<string, string>;
  /** Host-injected credential; follows the same policy as http.request. */
  credential?: HttpRequestOptions['credential'];
  /** Upper bound for the downloaded file. The host still applies its own limit. */
  maxBytes?: number;
  timeoutMs?: number;
  /** Require the declared media type or a recognizable raster signature for generic binary images. */
  expectedMediaType?: 'image' | 'audio' | 'video';
}
export interface AssetInfo {
  /** Content-addressed asset ID. Use it in extra fields; do not build host paths. */
  assetId: string;
  contentType: string;
  bytes: number;
  sha256: string;
}
export interface AssetPutInput {
  /** Canonical base64 bytes, at most 1 MiB decoded. Decode data URIs in guest code. */
  base64: string;
  contentType: string;
}

export interface ArticleOptions {
  headers?: Record<string, string>;
  encoding?: string;
  maxBytes?: number;
  timeoutMs?: number;
  /** For public collection, reject articles whose structured data declares a paywall. */
  requirePublicFullText?: boolean;
}
export interface ArticleResult {
  url: string;
  title?: string;
  author?: string;
  publishedAt?: string;
  content: string;
  contentHtml?: string;
}

export type BrowserProvider = 'obscura' | 'chrome' | 'chromium';

export interface BrowserOpenOptions {
  /** Browser for this session. Omit to use the deployment default. */
  provider?: BrowserProvider;
  url?: string;
  waitUntil?: 'commit' | 'load' | 'domcontentloaded' | 'networkidle';
  timeoutMs?: number;
  /** Use host-managed browser cookies (`browser_cookies` secret). Defaults to true. */
  session?: boolean;
  viewport?: { width: number; height: number };
  userAgent?: string;
  locale?: string;
  /** Opt-in response body capture for page.network(). Metadata is always kept. */
  capture?: {
    urlIncludes?: string;
    includeBody?: boolean;
    /** Raise the per-response limit for a filtered capture. Default 256 KiB, maximum 2 MiB of text. */
    maxBodyChars?: number;
    limit?: number;
  };
}
export interface BrowserActionOptions {
  timeoutMs?: number;
}
export interface BrowserElementOptions extends BrowserActionOptions {
  /** Select one embedded frame by a substring of its current URL. Ambiguous matches fail. */
  frameUrlIncludes?: string;
}
export interface BrowserGotoResult {
  url: string;
  status: number | null;
}
export interface BrowserWaitOptions {
  selector?: string;
  urlIncludes?: string;
  loadState?: 'load' | 'domcontentloaded' | 'networkidle';
  timeoutMs?: number;
  frameUrlIncludes?: string;
}
export interface BrowserScrollOptions {
  x?: number;
  y?: number;
  times?: number;
  delayMs?: number;
}
export interface BrowserNetworkOptions {
  urlIncludes?: string;
  method?: string;
  status?: number;
  limit?: number;
}
export interface BrowserNetworkRecord {
  url: string;
  method: string;
  status: number;
  contentType: string;
  at: number;
  body?: string;
}
export interface BrowserDownloadOptions {
  /** Direct URL, or a selector whose href/src is used. Provide exactly one. */
  url?: string;
  selector?: string;
  headers?: Record<string, string>;
  /** Defaults to 64 MiB. Permanent downloads may request up to 1 GiB. */
  maxBytes?: number;
  timeoutMs?: number;
}
export interface BrowserScreenshotOptions {
  fullPage?: boolean;
  selector?: string;
  clip?: { x: number; y: number; width: number; height: number };
}
export interface BrowserPage {
  goto(
    url: string,
    options?: BrowserActionOptions & {
      waitUntil?: BrowserOpenOptions['waitUntil'];
    },
  ): Promise<BrowserGotoResult>;
  click(selector: string, options?: BrowserElementOptions): Promise<void>;
  fill(
    selector: string,
    value: string,
    options?: BrowserElementOptions,
  ): Promise<void>;
  press(key: string): Promise<void>;
  scroll(options?: BrowserScrollOptions): Promise<void>;
  waitFor(options: BrowserWaitOptions): Promise<void>;
  extract(options: HtmlQueryOptions): Promise<Array<Record<string, string>>>;
  /** Evaluate a string expression in the page and return its JSON result. */
  evaluate(expression: string): Promise<JsonValue>;
  /** Evaluate in a same-page iframe selected by URL substring. */
  evaluateInFrame(options: {
    urlIncludes: string;
    expression: string;
    input?: JsonValue;
  }): Promise<JsonValue>;
  network(options?: BrowserNetworkOptions): Promise<BrowserNetworkRecord[]>;
  download(options: BrowserDownloadOptions): Promise<AssetInfo>;
  screenshot(options?: BrowserScreenshotOptions): Promise<AssetInfo>;
  close(): Promise<void>;
}

export interface CollectorContext {
  /** A preview can choose a smaller sample while using the same collection logic. */
  mode: 'preview' | 'run';
  /** Entry page/feed/profile URL from the current source record. */
  readonly sourceUrl: string;
  readonly config: Readonly<Record<string, JsonValue>>;
  readonly items: {
    /** Validate and persist one complete item, or collect it in the current preview. */
    commit(item: CollectedItem): Promise<void>;
  };
  readonly history: {
    /** Up to 200 external IDs; returns existing items once, in requested order. */
    lookup(externalIds: string[]): Promise<HistoryItem[]>;
    /** Up to 200 external IDs; returns owner-deleted/excluded IDs, not already-collected IDs. Use lookup/recent to identify saved items before fetching details. */
    excluded(externalIds: string[]): Promise<string[]>;
    recent(options?: HistoryRecentOptions): Promise<HistoryItem[]>;
  };
  readonly http: {
    /** Generic request. Returns status/headers/final URL/text; caller decides how to parse. */
    request(options: HttpRequestInput): Promise<HttpResponse>;
  };
  readonly rss: {
    read(url: string, options?: RssReadOptions): Promise<CollectedItem[]>;
  };
  readonly article: {
    /** Fetch and extract the main article text/HTML from a page URL. */
    read(url: string, options?: ArticleOptions): Promise<ArticleResult>;
  };
  /** Throw a classified source error; the engine records the code separately from the message. */
  fail(code: string, message?: string): never;
  readonly html: {
    /** Extract repeated rows with CSS selectors. */
    query(
      html: string,
      options: HtmlQueryOptions,
    ): Promise<Array<Record<string, string>>>;
  };
  readonly assets: {
    /** Download a binary asset to the host store; returns metadata, not a host path. */
    download(url: string, options?: AssetDownloadOptions): Promise<AssetInfo>;
    /** Archive inline/generated bytes in the same scoped asset store and run quota. */
    put(input: AssetPutInput): Promise<AssetInfo>;
  };
  /** Stateful browser session. Guest code controls flow; host owns the browser objects. */
  readonly browser: {
    open(options?: BrowserOpenOptions): Promise<BrowserPage>;
  };
  /** Bounded pause for polite request pacing. Host maximum is 10 seconds per call. */
  sleep(ms: number): Promise<void>;
  /** Append a line to this run's log. Do not log credentials or full response bodies. */
  log(...values: JsonValue[]): Promise<void>;
  readonly crypto: {
    digest(algorithm: 'sha256' | 'sha1' | 'md5', text: string): Promise<string>;
  };
}
/** Return null after individual commits. Array results support existing collectors. */
export type Collector = (
  ctx: CollectorContext,
) => Promise<CollectedItem[] | null>;
