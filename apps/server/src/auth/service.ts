import { z } from 'zod';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import QRCode from 'qrcode';
import { browserProviderSchema } from '@omniweaver/collector-sdk/contracts';
import {
  createHttpBroker,
  createCookieJar,
  type AssetStore,
  type BrowserRuntime,
  type BrowserScope,
  type HttpRequester,
  type HttpDependencies,
  type HttpPolicy,
} from '@omniweaver/collector-sdk/host';
import {
  authContextFactory,
  authComputationEntryCheck,
  authDeclarations,
  computationContextFactory,
} from '@omniweaver/collector-sdk/auth/host';
import type {
  AuthConnectionRecord,
  AuthEvent,
  AuthConnectionView,
  AuthSiteView,
  AuthSiteSetupView,
  AuthJson,
  AuthOutput,
  AuthRef,
  AuthRequest,
  AuthVerificationRule,
  AccountResolution,
  CallbackSpec,
  DisplayBlock,
  InputField,
  InteractionDraft,
  InteractionView,
  LoginDriverRecord,
  LoginSessionView,
  OAuthProfile,
  ProtocolStatus,
  SecureValue,
} from '@omniweaver/collector-sdk/auth';
import { authRefreshSchema, authSiteSetupInputSchema } from '@omniweaver/collector-sdk/auth';
import {
  CollectionError,
  authFailureCode,
  credentialStatus,
  toCollectionError,
} from '@omniweaver/collector-engine';
import {
  textPrefix,
  compile,
  execute,
  CapabilityError,
} from '@omniweaver/runtime';
import type { Capability, PreparedCode } from '@omniweaver/runtime';
import {
  authContextKey,
  connectionConfig,
  type AuthStore,
  type CredentialCommitValue,
} from '../persistence/auth-store.ts';
import type { LockManager } from '../persistence/locks.ts';
import {
  CAPABILITIES,
  authSessionLimits,
  authLoginRequestFields,
  authEventOutputBytes,
  compileDriver,
  validateDriverInput,
  validateBinding,
  connectionInputSchema,
} from './validation.ts';

type Observation = {
  status: number;
  authority: string;
  publicPaths: string[];
  /** Approved values from the original observation, never rewritten by computation. */
  publicValues: Record<string, AuthJson>;
  sources: string[];
};
type RefValue = {
  /** Host-only candidate lineage. Transformations retain all dependencies. */
  sources: string[];
  observation?: Observation;
  account?: { key?: string; name?: string };
  value: AuthJson;
  valueBytes: number;
  secret: boolean;
  protocolPrivate: boolean;
  useAt: string[];
  requestAt?: string[];
  kind: string;
  expiresAt: number;
  raw?: Buffer;
  contentType?: string;
};
type InteractionRecord = InteractionView & {
  consumed: boolean;
  fieldMap: Map<string, InputField>;
};

type LoginSession = {
  id: string;
  lifetime: AbortController;
  protocolRequests: Set<Promise<void>>;
  persistence?: Promise<void>;
  connection: AuthConnectionRecord;
  draft?: boolean;
  storedSources?: string[];
  accountName?: string;
  pendingCommit?: Extract<AuthOutput, { outcome: 'complete' }>;
  identityResetConfirmed?: boolean;
  driver: LoginDriverRecord;
  prepared: PreparedCode;
  computations: Record<string, PreparedCode>;
  method: string;
  mode: 'login' | 'verify' | 'refresh';
  state: AuthJson;
  refs: Map<string, RefValue>;
  sealedBytes: number;
  hostCalls: number;
  resourceLimitHit: boolean;
  interaction: InteractionRecord | null;
  status: LoginSessionView['status'];
  createdAt: number;
  expiresAt: number;
  deadline: number;
  timer?: NodeJS.Timeout;
  deadlineTimer?: NodeJS.Timeout;
  retentionTimer?: NodeJS.Timeout;
  timerKey?: string;
  submissions: Map<string, string>;
  cooldowns: Map<string, number>;
  acceptedActions: number;
  sensitiveInputs: number;
  eventCount: number;
  eventDeadline?: number;
  eventAbort?: AbortController;
  computeCalls: number;
  computeMs: number;
  secretKey: Buffer;
  cookieJar: ReturnType<typeof createCookieJar>;
  browserScope?: BrowserScope;
  cleanup?: Promise<void>;
  browserRefs: Set<string>;
  callbacks: Map<
    string,
    { state: string; spec: CallbackSpec; operation: string }
  >;
  operations: Map<string, OperationRecord>;
  result?: {
    credentialsSaved: true;
    identity: 'identified' | 'unknown';
    verification: 'verified' | 'unverified';
    connectionId: string;
    savedAt: string;
    expiresAt?: string;
  };
  error?: {
    code: string;
    message: string;
    details?: Record<string, string | number | boolean | null>;
  };
  finishedAt?: number;
  lockKey: string;
  lockToken: ReturnType<LockManager['acquire']>;
  clientId?: string;
  dispatch: Promise<void>;
};

interface OperationRecord {
  ref: string;
  kind: 'oauth' | 'device';
  profile: OAuthProfile;
  exchange?: import('../policies/contracts/accounts-exchange.ts').Decision;
  status: 'pending' | 'completed' | 'denied' | 'failed';
  result?: string;
  evidence?: string;
  errorCode?: string;
  timer?: NodeJS.Timeout;
  state?: string;
  verifier?: string;
  nonce?: string;
  redirectUri?: string;
  deviceCode?: string;
  intervalMs?: number;
  expiresAt: number;
}

export function maskSecret(value: string): string {
  // Treat the whole credential as one opaque string: first 4 and last 4
  // characters only. Cookie headers, JSON cookie arrays and plain tokens all
  // use the same rule so the preview never reveals a usable fragment.
  const text = value.trim();
  if (text.length <= 8) return '••••••••';
  return `${text.slice(0, 4)}****${text.slice(-4)}`;
}

export function credentialPreview(value: string, format: string): string {
  let display = value;
  try {
    if (format === 'oauth2') {
      const bundle = JSON.parse(value) as { access_token?: unknown };
      if (typeof bundle.access_token !== 'string') return '••••••••';
      display = bundle.access_token;
    } else if (format === 'browser_cookies_json') {
      const cookies = JSON.parse(value) as Array<{ value?: unknown }>;
      display =
        cookies
          .flatMap((item) =>
            typeof item.value === 'string' ? [item.value] : [],
          )
          .sort((a, b) => b.length - a.length)[0] ?? '';
    } else if (format === 'cookie_header') {
      display =
        value
          .split(';')
          .map((part) => part.slice(part.indexOf('=') + 1).trim())
          .sort((a, b) => b.length - a.length)[0] ?? '';
    }
  } catch {
    return '••••••••';
  }
  return maskSecret(display);
}

/** Compare cookie contents in the trusted host, never their lossy masked preview. */
function cookieIdentity(value: string, format: string): string | undefined {
  try {
    let pairs: Array<[string, string]>;
    if (format === 'browser_cookies_json') {
      const cookies: unknown = JSON.parse(value);
      if (
        !Array.isArray(cookies) ||
        !cookies.every(
          (item) =>
            item &&
            typeof item.name === 'string' &&
            typeof item.value === 'string',
        )
      )
        return;
      pairs = cookies.map((item) => [item.name, item.value]);
    } else if (format === 'cookie_header') {
      pairs = value
        .split(';')
        .filter((part) => part.trim())
        .map((part) => {
          const separator = part.indexOf('=');
          if (separator <= 0) throw new Error('INVALID_COOKIE');
          return [
            part.slice(0, separator).trim(),
            part.slice(separator + 1).trim(),
          ];
        });
    } else return;
    if (
      !pairs.length ||
      new Set(pairs.map(([name]) => name)).size !== pairs.length
    )
      return;
    return createHash('sha256')
      .update(JSON.stringify(pairs.sort(([a], [b]) => a.localeCompare(b))))
      .digest('hex');
  } catch {
    return undefined;
  }
}

/** A submitted value that is only a mask preview, never a usable credential. */
export function isMaskedSecret(value: string): boolean {
  const text = value.trim();
  return text === '••••••••' || /^[\s\S]{4}\*{4}[\s\S]{4}$/.test(text);
}

export interface LoginStartOptions {
  method?: string;
  clientId?: string;
  requestId?: string;
  retry?: boolean;
}
export interface SiteLoginOptions extends LoginStartOptions {
  label?: string;
  templateConnectionId?: string;
}
export interface AuthService {
  drivers(): Promise<
    Array<Pick<LoginDriverRecord, 'key' | 'name' | 'description' | 'updatedAt'>>
  >;
  driver(key: string): Promise<LoginDriverRecord | undefined>;
  saveDriver(input: unknown, expectedUpdatedAt?:string|null): Promise<LoginDriverRecord>;
  deleteDriver(key: string, expectedUpdatedAt?:string): Promise<void>;
  saveConnection(input: unknown): Promise<AuthConnectionRecord>;
  renameConnection(id: string, label: string): Promise<AuthConnectionView>;
  sites(): Promise<AuthSiteView[]>;
  siteSetup(driverKey: string): Promise<AuthSiteSetupView>;
  saveSiteSetup(driverKey: string, input: unknown): Promise<AuthSiteSetupView>;
  siteLogin(
    driverKey: string,
    options?: SiteLoginOptions,
  ): Promise<LoginSessionView>;
  deleteConnection(id: string): Promise<void>;
  startNew(
    input: unknown,
    options?: LoginStartOptions,
  ): Promise<LoginSessionView>;
  applicationSecrets(key: string): Promise<string[]>;
  setApplicationSecret(
    key: string,
    name: string,
    value: string,
  ): Promise<string[]>;
  deleteApplicationSecret(key: string, name: string): Promise<string[]>;
  connections(): Promise<AuthConnectionView[]>;
  connection(key: string): Promise<AuthConnectionView | undefined>;
  credentialsSet(
    key: string,
    values: Record<string, string>,
    confirmIdentityReset?: boolean,
  ): Promise<AuthConnectionView>;
  credentialsClear(key: string): Promise<AuthConnectionView>;
  start(
    key: string,
    options?: LoginStartOptions,
  ): Promise<LoginSessionView>;
  getSession(id: string): LoginSessionView | undefined;
  submit(
    id: string,
    input: {
      interactionId: string;
      actionId: string;
      submissionId: string;
      values: Record<string, string | boolean>;
    },
  ): Promise<LoginSessionView>;
  cancel(id: string): Promise<LoginSessionView>;
  handleOAuthCallback(
    connectionId: string,
    profileId: string,
    params: URLSearchParams,
  ): Promise<{ status: string; message?: string }>;
  handleCustomCallback(
    connectionId: string,
    channel: string,
    params: URLSearchParams,
  ): Promise<{ status: string; message?: string }>;
  /** Resolve a source secret, refreshing a standard OAuth bundle when needed. */
  resolveCredential(
    connectionId: string,
    name: string,
    destination?: string,
    format?: 'cookie_header',
  ): Promise<string | undefined>;
  cancelClient(clientId: string): Promise<void>;
  verify(key: string, method?: string): Promise<LoginSessionView>;
  refresh(
    key: string,
    method?: string,
    data?: AuthJson,
  ): Promise<LoginSessionView>;
  suspend(): Promise<void>;
  close(): Promise<void>;
}

const nowIso = () => new Date().toISOString();
function oauthBasic(clientId: string, secret: string) {
  const encoded = (value: string) =>
    new URLSearchParams({ v: value }).toString().slice(2);
  return `Basic ${Buffer.from(encoded(clientId) + ':' + encoded(secret)).toString('base64')}`;
}
let valueTestProgram: Promise<PreparedCode> | undefined;

function asJson(value: unknown): AuthJson {
  return value as AuthJson;
}
function canonical(value: AuthJson): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
/**
 * Keep a driver's own capability code (browser/credential denial) instead of
 * reporting it as an invalid output. One parser serves every sandbox shape.
 */
function driverErrorCode(error: unknown): string {
  if (error instanceof CapabilityError) return error.message;
  const code = toCollectionError(error).code;
  return code === 'COLLECTION_FAILED' || code === 'SANDBOX_EXECUTION_FAILED'
    ? 'AUTH_DRIVER_OUTPUT_INVALID'
    : code;
}
/**
 * One human sentence for a failed login step. The machine code stays on the
 * session for tools; people never see codes, JSON bodies or stacks here.
 */
function describeAuthFailure(code: string, hasBrowserSession: boolean): string {
  switch (code) {
    case 'SANDBOX_REQUIRES_LINUX':
    case 'SANDBOX_GVISOR_REQUIRED':
    case 'SANDBOX_IMAGE_INVALID':
    case 'SANDBOX_UNAVAILABLE':
      return '登录服务的运行环境尚未就绪，请联系管理员';
    case 'AUTH_ACCOUNT_MISMATCH':
      return '本次登录的账号与原连接不一致，原凭据已保留';
    case 'AUTH_ACCOUNT_EXISTS':
      return '该账号已有登录连接，请使用已有连接重新登录';
    case 'AUTH_BUSY':
      return '该账号正在登录或更新，请稍后重试';
    case 'AUTH_RESOURCE_LIMIT':
      return '本次登录的数据或操作已达到上限，请重新开始；若持续发生请检查登录方式';
    case 'AUTH_IDENTITY_CONFIRMATION_REQUIRED':
      return '无法确认是否为原账号，请明确确认替换或另存登录，原凭据已保留';
    case 'AUTH_EVIDENCE_CREDENTIAL_MISMATCH':
    case 'AUTH_EVIDENCE_UNBOUND':
      return '验证结果与本次凭据不匹配，原凭据已保留，请重新登录';
    case 'AUTH_IDENTITY_UNVERIFIED':
      return '账号身份尚未通过验证，无法合并登录';
    case 'AUTH_CREDENTIAL_MASKED':
      return '提交的是遮盖后的预览，请填写真实凭据';
    case 'AUTH_CREDENTIAL_INVALID':
      return hasBrowserSession
        ? '浏览器凭据格式无法识别，请重新发起登录'
        : '凭据格式无法识别，请按说明重新复制';
    case 'AUTH_CREDENTIAL_MISSING':
      return '缺少必要的凭据，请重新登录';
    case 'AUTH_VERIFICATION_REQUIRED':
      return '需要先验证凭据才能保存';
    case 'AUTH_REQUIRED':
    case 'AUTH_EXPIRED':
    case 'LOGIN_INVALID_CREDENTIALS':
    case 'INVALID_CREDENTIALS':
      return '凭据已失效，请重新登录';
    case 'AUTH_REAUTH_REQUIRED':
      return '登录方式已变更，请重新登录';
    case 'SECRET_NOT_FOUND':
      return '凭据缺失，请重新填写';
    case 'BROWSER_UNAVAILABLE':
      return '浏览器暂不可用，请联系管理员';
    case 'AUTH_BROWSER_DENIED':
    case 'AUTH_PAGE_SECRET_DENIED':
      return '登录页面不在允许范围内，请联系管理员';
    default:
      return '登录未能完成，请重试或联系管理员';
  }
}
function pointer(value: unknown, path: string): unknown {
  if (!path) return value;
  if (!path.startsWith('/')) throw new CapabilityError('AUTH_POINTER_INVALID');
  let current: unknown = value;
  for (const segment of path.slice(1).split('/')) {
    if (current === null || typeof current !== 'object')
      throw new CapabilityError('AUTH_POINTER_NOT_FOUND');
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!Object.hasOwn(current, key))
      throw new CapabilityError('AUTH_POINTER_NOT_FOUND');
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}
function scalar(value: unknown): value is string | number | boolean {
  return ['string', 'number', 'boolean'].includes(typeof value);
}
function isRef(value: unknown): value is AuthRef {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as { ref?: unknown }).ref === 'string',
  );
}
function absolute(originValue: string, path: string): string {
  const base = new URL(originValue);
  if (!path.startsWith('/')) throw new CapabilityError('AUTH_REQUEST_INVALID');
  const url = new URL(path, base);
  if (url.origin !== base.origin)
    throw new CapabilityError('AUTH_REQUEST_DENIED');
  return url.href;
}
function requestCookieHeader(value: AuthJson, target: URL): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) throw new CapabilityError('AUTH_COOKIE_INVALID');
  return value
    .flatMap((entry) => {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        typeof entry.name !== 'string' ||
        typeof entry.value !== 'string'
      )
        throw new CapabilityError('AUTH_COOKIE_INVALID');
      const scope =
        typeof entry.url === 'string' ? new URL(entry.url) : undefined;
      const domain =
        typeof entry.domain === 'string'
          ? entry.domain.toLowerCase()
          : scope?.hostname;
      if (!domain) throw new CapabilityError('AUTH_COOKIE_INVALID');
      const host = domain.replace(/^\./, '');
      if (
        target.hostname !== host &&
        !(domain.startsWith('.') && target.hostname.endsWith('.' + host))
      )
        return [];
      const path = typeof entry.path === 'string' ? entry.path : '/';
      if (
        target.pathname !== path &&
        !target.pathname.startsWith(path.endsWith('/') ? path : path + '/')
      )
        return [];
      if (entry.secure && target.protocol !== 'https:') return [];
      if (
        typeof entry.expires === 'number' &&
        entry.expires >= 0 &&
        entry.expires <= Date.now() / 1000
      )
        return [];
      return [`${entry.name}=${entry.value}`];
    })
    .join('; ');
}
function pathAllowed(prefix: string, pathname: string): boolean {
  if (prefix === '/') return true;
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}
function applicationSecretName(
  profile: Omit<OAuthProfile, 'clientId' | 'clientSecretName'>,
  clientId: string,
  previous?: OAuthProfile,
): string {
  if (previous) {
    const { clientId: oldId, clientSecretName, ...base } = previous;
    if (
      oldId === clientId &&
      clientSecretName &&
      canonical(asJson(base)) === canonical(asJson(profile))
    )
      return clientSecretName;
  }
  return (
    'oauth_' +
    createHash('sha256')
      .update(canonical(asJson({ profile, clientId })))
      .digest('hex')
      .slice(0, 40)
  );
}

export function createAuthService(options: {
  exchange?: import('../policies/service.ts').Policy<'accounts-exchange'>;
  renewal?: import('../policies/service.ts').Policy<'accounts-renewal'>;
  enabled?: () => boolean;
  store: AuthStore;
  privateNetworkAllowlist?: () => Promise<readonly string[]>;
  execute?: typeof execute;
  /** Independent capacity for nested no-IO computations and verification checks. */
  executeComputation?: typeof execute;
  browserRuntime?: BrowserRuntime;
  assets: AssetStore;
  temporaryAssets?: AssetStore;
  locks: LockManager;
  publicBaseUrl: string;
  /** Same DNS/proxy wiring as collector HTTP so login verification works behind DoH/fake-IP. */
  resolve?: HttpDependencies['resolve'];
  proxy?: string;
  proxyProvider?: () => Promise<string | undefined>;
  /** Trusted host transport; production defaults to the public-network broker. */
  request?: HttpRequester;
}): AuthService {
  const runCode = options.execute ?? execute;
  const runComputation = options.executeComputation ?? runCode;
  let stopping = new AbortController();
  let closed = false;
  let draining: Promise<void> | undefined;
  const preparations = new Set<Promise<void>>();
  function assertAvailable() {
    if (options.enabled?.() === false) throw new CollectionError('APPLICATION_DISABLED');
    if (stopping.signal.aborted) throw new CollectionError('SERVICE_RESTARTED');
  }
  function beginPreparation() {
    assertAvailable();
    const pending = Promise.withResolvers<void>();
    preparations.add(pending.promise);
    return () => {
      preparations.delete(pending.promise);
      pending.resolve();
    };
  }
  const protocolRequests = new Set<Promise<void>>();
  const sessions = new Map<string, LoginSession>();
  const byConnection = new Map<string, string>();
  const drafts = new Map<string, AuthConnectionRecord>();
  const identityCommits = new Map<string, Promise<void>>();
  const refreshes = new Map<string, Promise<string>>();
  const loginStarts = new Map<string, Promise<LoginSessionView>>();
  const preparingLogins = new Set<StartReceipt>();
  type StartReceipt = {
    hash: string;
    promise: Promise<LoginSessionView>;
    sessionId?: string;
    clientId: string;
    cancelled: boolean;
  };
  const pendingLoginRequests = new Set<StartReceipt>();
  const cancellingClients = new Map<string, Promise<void>>();
  const startReceipts = new Map<string, StartReceipt>();
  let startDigestKey = randomBytes(32);
  const refreshFailures = new Map<
    string,
    { until: number; credentialHash: string; error: CollectionError }
  >();
  const loadConnection = (id: string) =>
    drafts.get(id) ?? options.store.getConnection(id);
  async function prepareConnection(
    input: unknown,
  ): Promise<AuthConnectionRecord> {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new CollectionError('AUTH_CONNECTION_INVALID');
    const value = connectionInputSchema.parse(input);
    const allowed = new Set([
      'id',
      'driverKey',
      'label',
      'params',
      'policy',
      'credentialTargets',
      'oauthProfiles',
      'defaultMethod',
      'useProxy',
    ]);
    if (Object.keys(value).some((key) => !allowed.has(key)))
      throw new CollectionError('AUTH_CONNECTION_INVALID');
    if (typeof value.driverKey !== 'string')
      throw new CollectionError('AUTH_CONNECTION_INVALID');
    const driver = await options.store.getDriver(value.driverKey);
    if (!driver) throw new CollectionError('AUTH_NOT_FOUND');
    const id = value.id ?? randomUUID();
    const validated = validateBinding({ ...value, key: id }, driver.definition);
    const { key: _key, ...config } = validated;
    const date = nowIso();
    return {
      ...config,
      id: String(id),
      lastCompletedMethod: null,
      accountKey: null,
      accountName: null,
      authContextKey: authContextKey(config),
      verifiedAt: null,
      lastCheckedAt: null,
      lastError: null,
      createdAt: date,
      updatedAt: date,
    };
  }
  async function accountIdentity(
    session: LoginSession,
    output: Extract<AuthOutput, { outcome: 'complete' }>,
  ): Promise<string | undefined> {
    const accountRef =
      output.account ??
      (output.verification.status === 'verified'
        ? output.verification.evidence
        : undefined);
    if (!accountRef) return undefined;
    const ref = getRef(session, accountRef);
    if (
      !output.account &&
      (!ref.account || (ref.value as { kind?: string })?.kind !== 'oauth2')
    )
      return undefined;
    if (
      output.verification.status !== 'verified' ||
      !['evidence', 'identity'].includes(ref.kind) ||
      !ref.account
    )
      throw new CollectionError('AUTH_IDENTITY_UNVERIFIED');
    assertEvidenceBinding(session, ref, output);
    session.accountName = ref.account.name;
    return ref.account.key;
  }

  async function requestFor(
    connection: AuthConnectionRecord,
    policy: HttpPolicy,
  ): Promise<HttpRequester> {
    if (options.request) return options.request;
    const proxy = connection.useProxy
      ? ((await options.proxyProvider?.()) ?? options.proxy)
      : undefined;
    if (connection.useProxy && !proxy)
      throw new CollectionError('PROXY_NOT_CONFIGURED');
    return createHttpBroker(policy, {
      privateNetworkAllowlist: options.privateNetworkAllowlist,
      resolve: options.resolve,
      ...(proxy ? { proxy } : {}),
    });
  }

  async function protocolRequest(
    connection: AuthConnectionRecord,
    url: string,
    init: {
      method: 'GET' | 'POST';
      headers?: HeadersInit;
      body?: string;
      signal?: AbortSignal;
    },
    session?: LoginSession,
  ): Promise<Response> {
    const signals = [
      stopping.signal,
      ...(session ? [session.lifetime.signal] : []),
      ...(init.signal ? [init.signal] : []),
    ];
    const signal = AbortSignal.any(signals);
    if (signal.aborted) throw new CapabilityError('AUTH_CANCELLED');
    const pending = Promise.withResolvers<void>();
    protocolRequests.add(pending.promise);
    session?.protocolRequests.add(pending.promise);
    try {
      const timeoutMs = Math.max(
        1,
        Math.min(15_000, session ? session.deadline - Date.now() : 15_000),
      );
      const request = await requestFor(connection, {
        maxRedirects: 0,
        maxTextBytes: 1024 * 1024,
        timeoutMs,
      });
      const response = await request(
        url,
        {
          method: init.method,
          headers: Object.fromEntries(new Headers(init.headers)),
          body: init.body,
          maxRedirects: 0,
          maxBytes: 1024 * 1024,
          timeoutMs,
        },
        signal,
      );
      if (signal.aborted) throw new CapabilityError('AUTH_CANCELLED');
      return new Response(
        [204, 205, 304].includes(response.status)
          ? null
          : Uint8Array.from(response.body),
        {
          status: response.status,
          headers: response.headers,
        },
      );
    } finally {
      protocolRequests.delete(pending.promise);
      session?.protocolRequests.delete(pending.promise);
      pending.resolve();
    }
  }

  async function oidcIdentity(
    connection: AuthConnectionRecord,
    profile: OAuthProfile,
    data: Record<string, unknown>,
    nonce?: string,
    session?: LoginSession,
  ) {
    if (!profile.oidc) return undefined;
    if (typeof data.id_token !== 'string')
      throw new CollectionError('AUTH_OAUTH_ID_TOKEN_MISSING');
    const { payload } = await jwtVerify(
      data.id_token,
      createRemoteJWKSet(new URL(profile.oidc.jwksUri), {
        [customFetch]: (url, init) =>
          protocolRequest(connection, url, init, session),
      }),
      {
        issuer: profile.oidc.issuer,
        audience: profile.oidc.audience,
      },
    );
    if (!payload.sub || (nonce !== undefined && payload.nonce !== nonce))
      throw new CollectionError('AUTH_IDENTITY_UNVERIFIED');
    const name = payload.preferred_username ?? payload.name;
    return {
      key: options.store.hash(
        canonical({
          authority: payload.iss ?? profile.oidc.issuer,
          subject: payload.sub,
        }),
      ),
      name:
        typeof name === 'string' &&
        name.trim().length <= 200 &&
        !/[\x00-\x1f]/.test(name)
          ? name.trim()
          : undefined,
    };
  }
  const oauthStates = new Map<
    string,
    {
      sessionId: string;
      connectionId: string;
      profileId: string;
      verifier: string;
      redirectUri: string;
      operation: string;
      createdAt: number;
    }
  >();
  const customStates = new Map<
    string,
    {
      sessionId: string;
      connectionId: string;
      channel: string;
      expiresAt: number;
      spec: CallbackSpec;
    }
  >();
  const MAX_SESSIONS = authSessionLimits.activeLogins;
  const TERMINAL_TTL = 10 * 60 * 1000;

  function reserveLogin(receipt: StartReceipt) {
    assertLoginAvailable(receipt);
    if (preparingLogins.has(receipt)) return;
    const active = [...sessions.values()].filter(session =>
      ['waiting_user', 'validating'].includes(session.status),
    ).length;
    if (preparingLogins.size + active >= MAX_SESSIONS)
      throw new CollectionError('AUTH_LIMIT', '同时登录会话过多');
    preparingLogins.add(receipt);
  }

  function assertLoginAvailable(receipt: StartReceipt) {
    assertAvailable();
    if (receipt.cancelled)
      throw new CollectionError('LOGIN_SESSION_UNAVAILABLE', '登录所属客户端已停止，请读取已保存账号。');
  }
  async function loginRequest(
    intent: unknown,
    request: LoginStartOptions,
    launch: (receipt: StartReceipt) => Promise<LoginSessionView>,
  ) {
    assertAvailable();
    const clientId = request.clientId ?? 'owner';
    if (cancellingClients.has(clientId))
      throw new CollectionError('LOGIN_SESSION_UNAVAILABLE');
    const parsed = z
      .object(authLoginRequestFields)
      .safeParse({ requestId: request.requestId, retry: request.retry });
    if (!parsed.success || (parsed.data.retry && !parsed.data.requestId))
      throw new CollectionError('INVALID_ARGUMENT', '登录请求标识不合法');
    const key = parsed.data.requestId
      ? JSON.stringify([clientId, parsed.data.requestId])
      : undefined;
    let hash = '';
    if (key) {
      try {
        hash = createHmac('sha256', startDigestKey)
          .update(canonical(asJson(JSON.parse(JSON.stringify(intent)))))
          .digest('hex');
      } catch {
        throw new CollectionError('INVALID_ARGUMENT', '登录请求参数不合法');
      }
      const previous = startReceipts.get(key);
      if (previous) {
        if (previous.hash !== hash)
          throw new CollectionError(
            'INPUT_CONFLICT',
            '同一登录请求的参数已改变，请读取原状态或明确重新开始。',
          );
        if (!previous.sessionId) await previous.promise;
        const session = previous.sessionId
          ? sessions.get(previous.sessionId)
          : undefined;
        if (!session)
          throw new CollectionError(
            'LOGIN_SESSION_UNAVAILABLE',
            '原登录请求已不可用，请检查已保存账号，再明确重新开始。',
          );
        return view(session);
      }
      if (parsed.data.retry)
        throw new CollectionError(
          'LOGIN_SESSION_UNAVAILABLE',
          '原登录请求已不可用，请检查已保存账号，再明确重新开始。',
        );
      if (startReceipts.size >= authSessionLimits.startRequests)
        throw new CollectionError(
          'AUTH_LIMIT',
          '保留的登录请求过多，请稍后再试。',
        );
    }
    const release = beginPreparation();
    const receipt: StartReceipt = {
      hash,
      clientId,
      cancelled: false,
      promise: undefined!,
    };
    receipt.promise = Promise.resolve()
      .then(() => {
        assertLoginAvailable(receipt);
        return launch(receipt);
      })
      .then((result) => {
        receipt.sessionId = result.sessionId;
        return result;
      })
      .catch((error) => {
        if (key && !receipt.sessionId && startReceipts.get(key) === receipt)
          startReceipts.delete(key);
        throw error;
      })
      .finally(() => {
        pendingLoginRequests.delete(receipt);
        preparingLogins.delete(receipt);
        release();
      });
    pendingLoginRequests.add(receipt);
    if (key) startReceipts.set(key, receipt);
    return receipt.promise;
  }
  const publicBase = options.publicBaseUrl.replace(/\/$/, '');

  function redact(session: LoginSession, text: string, minimumSecretLength = 4): string {
    let result = text;
    for (const entry of session.refs.values()) {
      if (!entry.secret) continue;
      if (typeof entry.value === 'string' && entry.value.length >= minimumSecretLength)
        result = result.split(entry.value).join('[redacted]');
    }
    return result;
  }
  function filterCookies(cookieDomains: string[], value: AuthJson): AuthJson {
    if (!Array.isArray(value)) return value;
    const domains = cookieDomains.map((item) =>
      item.replace(/^\./, '').toLowerCase(),
    );
    if (!domains.length) return value;
    return value.filter((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item))
        return false;
      const cookie = item as Record<string, AuthJson>;
      const domain = String(cookie.domain ?? cookie.url ?? '')
        .replace(/^https?:\/\//, '')
        .replace(/^\//, '')
        .split('/')[0]
        .replace(/^\./, '')
        .toLowerCase();
      return domains.some(
        (allowed) => domain === allowed || domain.endsWith(`.${allowed}`),
      );
    });
  }
  /**
   * A pasted `Cookie` request header has no domain. The credential target's
   * first allowed origin supplies the Playwright `url` so the browser host can
   * inject the cookies it later reads from `browser_cookies`.
   */
  function cookieOrigin(useAt: string[]): string | undefined {
    for (const item of useAt) {
      try {
        const origin = new URL(item).origin;
        if (origin.startsWith('https://') || origin.startsWith('http://'))
          return origin;
      } catch {
        // Ignore malformed target origins instead of failing the whole login.
      }
    }
    return undefined;
  }
  function parseCookieHeader(
    value: string,
    useAt: string[],
  ): AuthJson[] | undefined {
    const url = cookieOrigin(useAt);
    if (!url) return undefined;
    // People often paste the whole "Cookie: ..." header line or a header
    // copied with line breaks; both are the same cookie set.
    const text = value.trim().replace(/^cookie\s*:\s*/i, '');
    const cookies: AuthJson[] = [];
    for (const part of text.split(/[;\r\n]+/)) {
      const pair = part.trim();
      if (!pair) continue;
      const index = pair.indexOf('=');
      const name = index > 0 ? pair.slice(0, index).trim() : '';
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) return undefined;
      cookies.push({ name, value: pair.slice(index + 1).trim(), url });
      if (cookies.length > 200) return undefined;
    }
    return cookies.length ? cookies : undefined;
  }
  /** Normalize any accepted cookie input into the host's Playwright array. */
  function browserCookies(
    cookieDomains: string[],
    useAt: string[],
    value: AuthJson,
  ): AuthJson[] {
    if (Array.isArray(value))
      return filterCookies(cookieDomains, value) as AuthJson[];
    if (typeof value === 'string') {
      const text = value.trim();
      if (text.startsWith('[')) {
        try {
          const parsed = JSON.parse(text) as AuthJson;
          if (Array.isArray(parsed))
            return filterCookies(cookieDomains, parsed) as AuthJson[];
        } catch {
          // Not JSON; fall through to the Cookie header parser.
        }
      }
      const parsed = parseCookieHeader(text, useAt);
      if (parsed) return parsed;
    }
    throw new CapabilityError('AUTH_CREDENTIAL_INVALID');
  }
  /** Accept browser-issued nameless cookies as long as they carry a value. */
  function cookieJsonValue(value: AuthJson): string {
    let list: AuthJson[] | undefined;
    if (Array.isArray(value)) list = value;
    else if (typeof value === 'string' && value.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(value) as AuthJson;
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        // Falls through to the explicit credential error below.
      }
    }
    if (
      !list?.length ||
      !list.every((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item))
          return false;
        const cookie = item as Record<string, AuthJson>;
        return (
          typeof cookie.name === 'string' &&
          typeof cookie.value === 'string' &&
          (cookie.name.length > 0 || cookie.value.length > 0) &&
          ((typeof cookie.url === 'string' && cookie.url.length > 0) ||
            (typeof cookie.domain === 'string' && cookie.domain.length > 0))
        );
      })
    )
      throw new CollectionError(
        'AUTH_CREDENTIAL_INVALID',
        'browser_cookies_json output must be a cookie array with name, value and url/domain',
      );
    return JSON.stringify(list);
  }
  function checkRefBudget(session: LoginSession, bytes: number) {
    if (
      session.resourceLimitHit ||
      session.refs.size >= authSessionLimits.handles ||
      session.sealedBytes + bytes > authSessionLimits.sealedBytes
    ) {
      session.resourceLimitHit = true;
      throw new CapabilityError('AUTH_RESOURCE_LIMIT');
    }
  }
  function putRef(
    session: LoginSession,
    value: AuthJson,
    input: Partial<RefValue> = {},
  ): AuthRef {
    if (
      session.lifetime.signal.aborted ||
      ['succeeded', 'failed', 'expired', 'cancelled'].includes(session.status)
    )
      throw new CapabilityError('AUTH_CANCELLED');
    checkRefBudget(session, 0);
    const valueBytes = Buffer.byteLength(
      typeof value === 'string' ? value : canonical(value),
    );
    const bytes = Math.max(valueBytes, input.raw?.byteLength ?? 0);
    checkRefBudget(session, bytes);
    session.sealedBytes += bytes;
    const ref = randomUUID();
    session.refs.set(ref, {
      value,
      valueBytes,
      sources: input.sources ?? (input.kind === 'oauth_bundle' ? [ref] : []),
      ...(input.observation ? { observation: input.observation } : {}),
      ...(input.account ? { account: input.account } : {}),
      secret: input.secret ?? false,
      protocolPrivate: input.protocolPrivate ?? false,
      useAt: input.useAt ?? [],
      ...(input.requestAt ? { requestAt: input.requestAt } : {}),
      kind: input.kind ?? 'value',
      expiresAt: input.expiresAt ?? session.expiresAt,
      ...(input.raw ? { raw: input.raw } : {}),
      ...(input.contentType ? { contentType: input.contentType } : {}),
    });
    return { ref };
  }
  function getRef(session: LoginSession, ref: unknown): RefValue {
    if (!isRef(ref) || !session.refs.has(ref.ref))
      throw new CapabilityError('AUTH_REF_INVALID');
    const value = session.refs.get(ref.ref)!;
    if (value.expiresAt <= Date.now())
      throw new CapabilityError('AUTH_REF_EXPIRED');
    return value;
  }
  function sourcesOf(
    session: LoginSession,
    value: unknown,
    secretsOnly = false,
  ): string[] {
    if (isRef(value)) {
      const entry = getRef(session, value);
      return secretsOnly && !entry.secret ? [] : entry.sources;
    }
    if (!value || typeof value !== 'object') return [];
    return [
      ...new Set(
        Object.values(value).flatMap((item) =>
          sourcesOf(session, item, secretsOnly),
        ),
      ),
    ];
  }
  function observationOf(
    session: LoginSession,
    value: unknown,
  ): Observation | undefined {
    if (isRef(value)) return getRef(session, value).observation;
    if (!value || typeof value !== 'object') return undefined;
    const observations = Object.values(value)
      .map((item) => observationOf(session, item))
      .filter((v): v is Observation => !!v);
    // A computation can retain one controlled observation, but cannot combine different proofs.
    return observations.length &&
      observations.every((v) => v === observations[0])
      ? observations[0]
      : undefined;
  }
  function candidateSources(
    session: LoginSession,
    value: AuthJson,
    format: string,
  ): string[] {
    // Equality is used only to bind evidence to a candidate, never to identify/deduplicate an account.
    const cookie = cookieIdentity(
      typeof value === 'string' ? value : JSON.stringify(value),
      format,
    );
    return [
      createHmac('sha256', session.secretKey)
        .update(cookie ? `cookie:${cookie}` : canonical({ format, value }))
        .digest('hex'),
    ];
  }
  async function browserCredentialSources(
    session: LoginSession,
    page: RefValue,
  ): Promise<string[]> {
    const cookies = await session.browserScope!.command(
      'cookies',
      String((page.value as { sessionId?: string }).sessionId),
      {},
      executionBudget(session, 15_000).signal,
    );
    const filtered = filterCookies(
      session.connection.policy.cookieDomains,
      asJson(cookies),
    );
    return Array.isArray(filtered) && filtered.length
      ? candidateSources(session, filtered, 'browser_cookies_json')
      : [];
  }
  function assertEvidenceBinding(
    session: LoginSession,
    evidence: RefValue,
    output: Extract<AuthOutput, { outcome: 'complete' }>,
  ) {
    const candidates =
      session.mode === 'verify'
        ? (session.storedSources ?? [])
        : sourcesOf(session, output.credentials);
    if (
      !evidence.sources.length ||
      !candidates.length ||
      evidence.sources.some((source) => !candidates.includes(source)) ||
      (session.mode === 'login' &&
        candidates.some((source) => !evidence.sources.includes(source)))
    )
      throw new CollectionError('AUTH_EVIDENCE_CREDENTIAL_MISMATCH');
  }
  function resolve(
    session: LoginSession,
    value: SecureValue,
    useAt: string[],
    allowProtocolPrivate = false,
    requestUrl?: string,
  ): AuthJson {
    let remaining = authSessionLimits.sealedBytes;
    function spend(bytes: number) {
      remaining -= bytes;
      if (remaining < 0) {
        session.resourceLimitHit = true;
        throw new CapabilityError('AUTH_RESOURCE_LIMIT');
      }
    }
    function read(value: SecureValue): AuthJson {
      if (isRef(value)) {
        const entry = getRef(session, value);
        if (
          entry.requestAt &&
          useAt.length &&
          !entry.requestAt.includes(requestUrl ?? '')
        )
          throw new CapabilityError('AUTH_DESTINATION_DENIED');
        if (entry.protocolPrivate && !allowProtocolPrivate)
          throw new CapabilityError('AUTH_REF_FORBIDDEN');
        if (
          entry.secret &&
          entry.useAt.length &&
          useAt.length &&
          !entry.useAt.some((origin) => useAt.includes(origin))
        )
          throw new CapabilityError('AUTH_DESTINATION_DENIED');
        spend(entry.valueBytes);
        return entry.value;
      }
      if (Array.isArray(value)) {
        spend(2 + Math.max(0, value.length - 1));
        return value.map(read);
      }
      if (value && typeof value === 'object') {
        const entries = Object.entries(value);
        spend(2 + Math.max(0, entries.length - 1));
        return Object.fromEntries(
          entries.map(([key, item]) => {
            spend(Buffer.byteLength(JSON.stringify(key)) + 1);
            return [key, read(item)];
          }),
        );
      }
      spend(
        Buffer.byteLength(
          typeof value === 'string' ? value : canonical(value as AuthJson),
        ),
      );
      return value as AuthJson;
    }
    return read(value);
  }
  function hasSecretRef(session: LoginSession, value: SecureValue): boolean {
    if (isRef(value)) return getRef(session, value).secret;
    if (Array.isArray(value))
      return value.some((item) => hasSecretRef(session, item));
    if (value && typeof value === 'object')
      return Object.values(value).some((item) => hasSecretRef(session, item));
    return false;
  }
  function requestAtFor(
    session: LoginSession,
    value: SecureValue,
  ): string[] | undefined {
    let result: string[] | undefined;
    const visit = (item: SecureValue) => {
      if (isRef(item)) {
        const allowed = getRef(session, item).requestAt;
        if (allowed)
          result = result ? result.filter((p) => allowed.includes(p)) : allowed;
      } else if (Array.isArray(item)) item.forEach(visit);
      else if (item && typeof item === 'object')
        Object.values(item).forEach(visit);
    };
    visit(value);
    return result;
  }
  function intersectUseAt(session: LoginSession, value: SecureValue): string[] {
    if (isRef(value)) {
      const entry = getRef(session, value);
      return entry.secret ? entry.useAt : [];
    }
    let result: string[] | undefined;
    const visit = (item: SecureValue) => {
      if (isRef(item)) {
        const entry = getRef(session, item);
        if (!entry.secret) return;
        result =
          result === undefined
            ? entry.useAt
            : result.filter((origin) => entry.useAt.includes(origin));
      } else if (Array.isArray(item)) item.forEach(visit);
      else if (item && typeof item === 'object')
        Object.values(item).forEach(visit);
    };
    visit(value);
    return result ?? [];
  }

  function view(session: LoginSession): LoginSessionView {
    const base = {
      sessionId: session.id,
      connectionId: session.connection.id,
      driverKey: session.driver.key,
      driverHash: session.driver.codeHash,
      method: session.method,
      createdAt: new Date(session.createdAt).toISOString(),
      expiresAt: new Date(session.expiresAt).toISOString(),
      fallbackUrl: `${publicBase}/login/sessions/${session.id}`,
      pollAfterMs: ['succeeded', 'failed', 'expired', 'cancelled'].includes(
        session.status,
      )
        ? 0
        : 2000,
    };
    if (session.status === 'waiting_user') {
      if (!session.interaction) {
        return { ...base, status: 'validating' };
      }
      const {
        fieldMap: _fieldMap,
        consumed: _consumed,
        ...interaction
      } = session.interaction;
      return {
        ...base,
        status: 'waiting_user',
        interaction,
        ...(session.error ? { error: session.error } : {}),
      };
    }
    if (session.status === 'validating')
      return { ...base, status: 'validating' };
    if (session.status === 'succeeded')
      return {
        ...base,
        status: 'succeeded',
        result: session.result!,
        finishedAt: new Date(session.finishedAt ?? Date.now()).toISOString(),
      };
    return {
      ...base,
      status: session.status as 'failed' | 'expired' | 'cancelled',
      error: session.error ?? {
        code: 'AUTH_FAILED',
        message: '登录流程未完成',
      },
      finishedAt: new Date(session.finishedAt ?? Date.now()).toISOString(),
    };
  }

  function failSession(
    session: LoginSession,
    code: string,
    message: string,
    details?: Record<string, string | number | boolean>,
  ) {
    if (
      ['succeeded', 'failed', 'expired', 'cancelled'].includes(session.status)
    )
      return;
    session.status = 'failed';
    session.error = { code, message, ...(details ? { details } : {}) };
    session.finishedAt = Date.now();
    void cleanup(session, true);
  }
  function cancelSession(
    session: LoginSession,
    status: 'cancelled' | 'expired',
  ) {
    if (
      ['succeeded', 'failed', 'expired', 'cancelled'].includes(session.status)
    )
      return;
    session.status = status;
    session.error = {
      code: status === 'cancelled' ? 'AUTH_CANCELLED' : 'AUTH_EXPIRED',
      message: status === 'cancelled' ? '登录已取消' : '登录会话已过期',
    };
    session.finishedAt = Date.now();
    void cleanup(session, true);
  }
  function cleanup(session: LoginSession, closeBrowser: boolean): Promise<void> {
    if (session.cleanup) return session.cleanup;
    session.cleanup = Promise.resolve().then(async () => {
      session.lifetime.abort();
      session.eventAbort?.abort();
      if (session.deadlineTimer) clearTimeout(session.deadlineTimer);
      session.deadlineTimer = undefined;
      await Promise.allSettled([...session.protocolRequests]);
      if (session.persistence) await Promise.allSettled([session.persistence]);
      if (session.timer) clearTimeout(session.timer);
      session.timer = undefined;
      if (closeBrowser && session.browserScope)
        await session.browserScope.close().catch(() => {});
      session.browserScope = undefined;
      session.pendingCommit = undefined;
      if (byConnection.get(session.connection.id) === session.id)
        byConnection.delete(session.connection.id);
      byConnection.delete(session.lockKey.slice(5));
      drafts.delete(session.lockKey.slice(5));
      if (session.mode === 'login') session.lockToken.release();
      for (const [state, receiver] of [...customStates.entries()] as Array<
        [string, { sessionId: string }]
      >) {
        if (receiver.sessionId === session.id) {
          customStates.delete(state);
          session.callbacks.delete(state);
        }
      }
      for (const [state, entry] of oauthStates.entries())
        if (entry.sessionId === session.id) oauthStates.delete(state);
      for (const operation of session.operations.values()) {
        if (operation.timer) clearTimeout(operation.timer);
        operation.timer = undefined;
        if (operation.state) oauthStates.delete(operation.state);
      }
      session.refs.clear();
      session.sealedBytes = 0;
      session.operations.clear();
      session.callbacks.clear();
      session.browserRefs.clear();
      session.state = null;
      session.interaction = null;
      session.cookieJar = createCookieJar();
      session.prepared = { code: '', hash: session.prepared.hash };
      session.computations = {};
      session.driver = { ...session.driver, code: '', computations: {} };
      session.retentionTimer = setTimeout(() => {
        if (
          ['succeeded', 'failed', 'expired', 'cancelled'].includes(session.status)
        ) {
          sessions.delete(session.id);
          for (const [key, receipt] of startReceipts)
            if (receipt.sessionId === session.id) startReceipts.delete(key);
        }
      }, TERMINAL_TTL);
      session.retentionTimer.unref?.();
    });
    return session.cleanup;
  }

  function validateDraft(
    session: LoginSession,
    draft: InteractionDraft,
  ): InteractionRecord {
    if (!draft || typeof draft !== 'object')
      throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
    if (typeof draft.title !== 'string' || draft.title.length > 200)
      throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
    if (
      !Array.isArray(draft.blocks) ||
      draft.blocks.length < 1 ||
      draft.blocks.length > 20
    )
      throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
    if (!Array.isArray(draft.fields) || draft.fields.length > 10)
      throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
    if (!Array.isArray(draft.actions) || draft.actions.length > 8)
      throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
    const blocks: DisplayBlock[] = draft.blocks.map((block) => {
      if (!block || typeof block !== 'object')
        throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
      switch (block.type) {
        case 'text':
          if (typeof block.text !== 'string' || block.text.length > 4000)
            throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
          return block;
        case 'image':
          if (
            !block.image ||
            typeof block.image.assetId !== 'string' ||
            !session.refs.has(block.image.assetId)
          ) {
            // asset refs are not generic refs; accept only host-generated ids
            if (
              !block.image?.assetId ||
              !/^(?:[a-f0-9]{64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(
                block.image.assetId,
              )
            )
              throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
          }
          return block;
        case 'code':
          if (
            typeof block.text !== 'string' ||
            block.text.length > 4000 ||
            typeof block.label !== 'string' ||
            block.label.length > 200
          )
            throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
          return { ...block, copyable: Boolean(block.copyable) };
        case 'link': {
          if (typeof block.href !== 'string' || block.href.length > 4096)
            throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
          const url = new URL(block.href);
          if (
            !['http:', 'https:'].includes(url.protocol) ||
            !session.connection.policy.externalOrigins.includes(url.origin)
          )
            throw new CapabilityError('AUTH_LINK_DENIED');
          return block;
        }
        default:
          throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
      }
    });
    const fieldNames = new Set<string>();
    const fields = draft.fields.map((field) => {
      if (
        !field ||
        typeof field.name !== 'string' ||
        fieldNames.has(field.name) ||
        typeof field.label !== 'string' ||
        !['text', 'password', 'textarea', 'select', 'checkbox'].includes(
          field.control,
        )
      )
        throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
      fieldNames.add(field.name);
      const sensitive =
        Boolean(field.sensitive) ||
        field.control === 'password' ||
        /(?:password|passwd|token|cookie|otp|secret|recovery)/i.test(
          `${field.name} ${field.label} ${field.autocomplete ?? ''}`,
        );
      return { ...field, sensitive };
    });
    const actionIds = new Set<string>();
    const actions = draft.actions.map((action) => {
      if (
        !action ||
        typeof action.id !== 'string' ||
        actionIds.has(action.id) ||
        typeof action.label !== 'string' ||
        !Array.isArray(action.submitFields)
      )
        throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
      actionIds.add(action.id);
      for (const name of action.submitFields)
        if (!fieldNames.has(name))
          throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
      return { ...action };
    });
    const ttl = Math.min(
      Math.max(1000, Number(draft.expiresInMs ?? 300_000)),
      Math.max(1000, session.deadline - Date.now()),
    );
    return {
      id: randomUUID(),
      title: draft.title,
      blocks,
      fields,
      actions,
      expiresInMs: ttl,
      expiresAt: new Date(Date.now() + ttl).toISOString(),
      consumed: false,
      fieldMap: new Map(fields.map((field) => [field.name, field])),
    };
  }

  async function checkCredentials(
    session: LoginSession,
    source: AuthRequest | AuthRef,
    rule: AuthVerificationRule,
    optional = false,
  ): Promise<AuthRef | AccountResolution> {
    if (
      !rule ||
      !Number.isInteger(rule.status) ||
      rule.status < 100 ||
      rule.status > 599
    )
      throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
    for (const path of [
      rule.pointer,
      rule.accountPointer,
      rule.accountNamePointer,
    ]) {
      if (
        path !== undefined &&
        (typeof path !== 'string' ||
          path.length > 512 ||
          (path !== '' && !path.startsWith('/')))
      )
        throw new CapabilityError('AUTH_IDENTITY_INVALID');
    }
    if (
      rule.accountAuthority !== undefined &&
      (typeof rule.accountAuthority !== 'string' ||
        !/^https:\/\/[^\s#?]+$/.test(rule.accountAuthority) ||
        rule.accountAuthority.length > 512)
    )
      throw new CapabilityError('AUTH_IDENTITY_INVALID');
    let responseStatus: number | undefined;
    const unavailable = (
      reason: Extract<AccountResolution, { status: 'unavailable' }>['reason'],
    ): AccountResolution => ({
      status: 'unavailable',
      reason,
      ...(responseStatus === undefined ? {} : { responseStatus }),
    });
    let response: AuthRef;
    try {
      response = isRef(source)
        ? source
        : (
            await perform(
              session,
              source,
              optional
                ? Math.max(
                    1,
                    Math.min(
                      4000,
                      (session.eventDeadline ?? Date.now() + 5000) -
                        Date.now() -
                        1000,
                    ),
                  )
                : undefined,
            )
          ).ref;
    } catch (error) {
      if (
        optional &&
        error instanceof Error &&
        ['HTTP_TIMEOUT', 'HTTP_FAILED'].includes(error.message)
      )
        return unavailable('transport');
      throw error;
    }
    const entry = getRef(session, response);
    const observation = entry.observation;
    responseStatus = observation?.status;
    if (!observation || !observation.sources.length)
      throw new CapabilityError('AUTH_EVIDENCE_UNBOUND');
    if (
      rule.accountNamePointer !== undefined &&
      !observation.publicPaths.includes(rule.accountNamePointer)
    )
      throw new CapabilityError('AUTH_IDENTITY_INVALID');
    let ok = observation.status === rule.status;
    if (ok && rule.computation) {
      if (!Object.hasOwn(session.computations, rule.computation))
        throw new CapabilityError('AUTH_COMPUTE_NOT_FOUND');
      const module = session.computations[rule.computation];
      if (!module) throw new CapabilityError('AUTH_COMPUTE_NOT_FOUND');
      const result = await computeInSession(
        session,
        module,
        { response: { status: observation.status, body: entry.value } },
        { 'auth.randomBytes': async () => [] },
      );
      ok = result === true;
    } else if (ok && rule.pointer !== undefined) {
      try {
        ok = pointer(entry.value, rule.pointer) === rule.equals;
      } catch (error) {
        if (
          optional &&
          error instanceof CapabilityError &&
          error.message === 'AUTH_POINTER_NOT_FOUND'
        )
          return unavailable('response_mismatch');
        throw error;
      }
    }
    if (!ok) {
      if (optional)
        return unavailable(
          observation.status === 401
            ? 'unauthenticated'
            : observation.status === 403
              ? 'permission'
              : 'response_mismatch',
        );
      throw new CapabilityError('LOGIN_INVALID_CREDENTIALS');
    }
    let accountKey: string | undefined;
    let accountName: string | undefined;
    if (rule.accountPointer !== undefined) {
      let subject: unknown;
      try {
        subject = pointer(entry.value, rule.accountPointer);
      } catch (error) {
        if (!(
          optional &&
          error instanceof CapabilityError &&
          error.message === 'AUTH_POINTER_NOT_FOUND'
        ))
          throw error;
      }
      if (
        (typeof subject === 'string' &&
          subject.trim() &&
          subject.length <= 512 &&
          !/[\x00-\x1f]/.test(subject)) ||
        (typeof subject === 'number' && Number.isSafeInteger(subject))
      )
        accountKey = options.store.hash(
          canonical({
            authority: rule.accountAuthority ?? observation.authority,
            subject: String(subject),
          }),
        );
      else if (!optional) throw new CapabilityError('AUTH_IDENTITY_INVALID');
    }
    if (rule.accountNamePointer !== undefined) {
      let name: unknown;
      try {
        name = observation.publicValues[rule.accountNamePointer];
      } catch {
        /* Optional display field. */
      }
      if (
        typeof name === 'string' &&
        name.trim() &&
        name.trim().length <= 200 &&
        !/[\x00-\x1f]/.test(name)
      )
        accountName = name.trim();
    }
    if (optional && !accountKey && !accountName)
      return unavailable('missing_profile');
    const account =
      accountKey || accountName
        ? { key: accountKey, name: accountName }
        : undefined;
    const ref = putRef(
      session,
      { status: observation.status },
      {
        secret: false,
        useAt: [],
        kind: optional ? 'identity' : 'evidence',
        sources: observation.sources,
        observation,
        ...(account ? { account } : {}),
      },
    );
    return optional
      ? {
          status: 'resolved',
          account: ref,
          source: response,
          identity: accountKey ? 'identified' : 'unknown',
        }
      : ref;
  }

  function capabilitiesFor(session: LoginSession): Record<string, Capability> {
    const cap =
      (
        fn: (args: AuthJson[], signal: AbortSignal) => Promise<AuthJson>,
      ): Capability =>
      async (args, signal) => {
        if (signal.aborted) throw new CapabilityError('AUTH_CANCELLED');
        try {
          return await fn(args, signal);
        } catch (error) {
          if (error instanceof CapabilityError) throw error;
          const message =
            error instanceof Error &&
            (/^AUTH_[A-Z0-9_]+$/.test(error.message) ||
              /^(HTTP_(TIMEOUT|FAILED|ABORTED|BODY_LIMIT|HEADER_LIMIT|STATUS_[0-9]{3})|NETWORK_DENIED|REDIRECT_LIMIT|URL_LIMIT|INVALID_HTTP_HEADER|INVALID_HTTP_METHOD|BROWSER_(EGRESS_CONFIG_INVALID|EGRESS_NOT_CONFIGURED|EGRESS_UNSUPPORTED|OPERATION_FAILED|UNAVAILABLE|CANCELLED|TIMEOUT|SESSION_NOT_FOUND|SESSION_INVALID|RESULT_TOO_LARGE|LIMIT|FRAME_NOT_FOUND|DIALOG_NOT_FOUND))$/.test(
                error.message,
              ))
              ? error.message
              : 'AUTH_SDK_FAILED';
          throw new CapabilityError(message);
        }
      };
    const allowSecretCompute = session.connection.policy.secretCompute;
    return {
      'auth.compute': cap(async (args) => {
        const options = args[0] as { name?: unknown; input?: SecureValue };
        if (!options || typeof options.name !== 'string')
          throw new CapabilityError('AUTH_COMPUTE_INVALID');
        if (!Object.hasOwn(session.driver.computations, options.name) || !Object.hasOwn(session.computations, options.name))
          throw new CapabilityError('AUTH_COMPUTE_NOT_FOUND');
        if (hasSecretRef(session, options.input ?? null) && !allowSecretCompute)
          throw new CapabilityError('AUTH_COMPUTE_DENIED');
        const input = resolve(session, options.input ?? null, []);
        const prepared = session.computations[options.name];
        let randomUsed = 0;
        const result = await computeInSession(session, prepared, input, {
          'auth.randomBytes': async (values) => {
            const length = values[0];
            if (
              typeof length !== 'number' ||
              !Number.isInteger(length) ||
              length < 0 ||
              length > 4096 ||
              randomUsed + length > 16 * 1024
            )
              throw new CapabilityError('AUTH_COMPUTE_LIMIT');
            randomUsed += length;
            return [...randomBytes(length)];
          },
        });
        return putRef(session, result, {
          secret: hasSecretRef(session, options.input ?? null),
          useAt: intersectUseAt(session, options.input ?? null),
          requestAt: requestAtFor(session, options.input ?? null),
          kind: 'compute',
          sources: sourcesOf(session, options.input ?? null),
          observation: observationOf(session, options.input ?? null),
        });
      }),
      'auth.randomBytes': async (args) => {
        const length = args[0];
        if (typeof length !== 'number' || length < 0 || length > 4096)
          throw new CapabilityError('AUTH_COMPUTE_LIMIT');
        return [...randomBytes(length)];
      },
      'auth.crypto.digest': async (args) => {
        const algorithm = args[0];
        if (!['sha256', 'sha1', 'md5'].includes(String(algorithm)))
          throw new CapabilityError('AUTH_CRYPTO_INVALID');
        const value = resolve(session, args[1] as SecureValue, []);
        return putRef(
          session,
          createHash(String(algorithm))
            .update(typeof value === 'string' ? value : canonical(value))
            .digest('hex'),
          {
            secret: hasSecretRef(session, args[1] as SecureValue),
            useAt: intersectUseAt(session, args[1] as SecureValue),
            requestAt: requestAtFor(session, args[1] as SecureValue),
            kind: 'digest',
            sources: sourcesOf(session, args[1]),
          },
        );
      },
      'auth.crypto.hmac': async (args) => {
        const algorithm = args[0];
        if (!['sha256', 'sha512'].includes(String(algorithm)))
          throw new CapabilityError('AUTH_CRYPTO_INVALID');
        const key = getRef(session, args[1]);
        if (key.protocolPrivate)
          throw new CapabilityError('AUTH_REF_FORBIDDEN');
        if (key.secret && !allowSecretCompute)
          throw new CapabilityError('AUTH_COMPUTE_DENIED');
        const value = resolve(session, args[2] as SecureValue, []);
        return putRef(
          session,
          createHmac(String(algorithm), String(key.value))
            .update(typeof value === 'string' ? value : canonical(value))
            .digest('hex'),
          {
            secret: key.secret || hasSecretRef(session, args[2] as SecureValue),
            useAt: key.useAt,
            requestAt: requestAtFor(session, [args[1], args[2]] as SecureValue),
            kind: 'hmac',
            sources: sourcesOf(session, [args[1], args[2]]),
          },
        );
      },
      'auth.application.credentials': cap(async (args) => {
        const [id] = z.tuple([z.string().min(1).max(120)]).parse(args);
        const profile = session.connection.oauthProfiles.find(
          (p) => p.id === id,
        );
        if (!profile) throw new CapabilityError('AUTH_OAUTH_PROFILE_INVALID');
        if (!profile.clientSecretName)
          throw new CapabilityError('AUTH_OAUTH_SECRET_MISSING');
        const origin = new URL(profile.tokenEndpoint).origin;
        if (
          !origin.startsWith('https://') ||
          !session.connection.policy.network.some(
            (g) =>
              g.origin === origin &&
              g.methods.includes('POST') &&
              pathAllowed(
                g.pathPrefix,
                new URL(profile.tokenEndpoint).pathname,
              ),
          )
        )
          throw new CapabilityError('AUTH_DESTINATION_DENIED');
        const secret = await options.store.getApplicationSecret(
          session.driver.key,
          profile.clientSecretName,
        );
        if (!secret) throw new CapabilityError('AUTH_OAUTH_SECRET_MISSING');
        return {
          clientId: profile.clientId,
          clientSecret: putRef(session, secret, {
            secret: true,
            useAt: [origin],
            requestAt: [profile.tokenEndpoint],
            kind: 'value',
          }),
        };
      }),
      'auth.http.request': cap(async (args) => {
        const request = args[0] as unknown as AuthRequest;
        return perform(session, request);
      }),
      'auth.values.select': async (args) => {
        const entry = getRef(session, args[0]);
        const selected = pointer(entry.value, String(args[1] ?? ''));
        return putRef(session, asJson(selected), {
          secret: entry.secret,
          protocolPrivate: entry.protocolPrivate,
          useAt: entry.useAt,
          requestAt: entry.requestAt,
          kind: 'value',
          sources: entry.sources,
        });
      },
      'auth.values.format': async (args) => {
        const value = resolve(session, args[0] as SecureValue, []);
        const encoding = String(args[1]);
        let result: AuthJson;
        if (encoding === 'text')
          result = Array.isArray(value)
            ? value.filter(scalar).map(String).join('')
            : scalar(value)
              ? String(value)
              : canonical(value);
        else if (encoding === 'json') result = canonical(value);
        else if (encoding === 'form') {
          if (!value || typeof value !== 'object' || Array.isArray(value))
            throw new CapabilityError('AUTH_FORMAT_INVALID');
          const params = new URLSearchParams();
          for (const [key, item] of Object.entries(value))
            if (scalar(item)) params.set(key, String(item));
          result = params.toString();
        } else if (encoding === 'base64')
          result = Buffer.from(
            typeof value === 'string' ? value : canonical(value),
          ).toString('base64');
        else if (encoding === 'url')
          result = encodeURIComponent(
            typeof value === 'string' ? value : canonical(value),
          );
        else throw new CapabilityError('AUTH_FORMAT_INVALID');
        return putRef(session, result, {
          secret: hasSecretRef(session, args[0] as SecureValue),
          useAt: intersectUseAt(session, args[0] as SecureValue),
          requestAt: requestAtFor(session, args[0] as SecureValue),
          kind: 'formatted',
          sources: sourcesOf(session, args[0]),
        });
      },
      'auth.values.test': cap(async (args) => {
        const entry = getRef(session, args[0]);
        const rule = args[1] as {
          op?: string;
          expected?: string;
          pattern?: string;
        };
        const value = entry.value;
        const text = typeof value === 'string' ? value : canonical(value);
        if (rule?.op === 'exists') return value !== null && value !== undefined;
        if (rule?.op === 'equals') return text === String(rule.expected ?? '');
        if (rule?.op === 'matches') {
          if (
            typeof rule.pattern !== 'string' ||
            rule.pattern.length > 256 ||
            Buffer.byteLength(text) > 64 * 1024
          )
            throw new CapabilityError('AUTH_TEST_INVALID');
          const prepared = await (valueTestProgram ??= compile(
            `import type { AuthComputation } from '@omniweaver/collector-sdk/auth';
             export default ((ctx) => {
               const input = ctx.input as { text: string; pattern: string };
               try { return new RegExp(input.pattern).test(input.text); }
               catch { return null; }
             }) satisfies AuthComputation;`,
            {
              moduleName: '@omniweaver/collector-sdk/auth',
              declarations: authDeclarations,
              entryCheck: authComputationEntryCheck,
            },
          ));
          const result = await computeInSession(
            session,
            prepared,
            { text, pattern: rule.pattern },
            {},
            1000,
          );
          if (typeof result !== 'boolean')
            throw new CapabilityError('AUTH_TEST_INVALID');
          return result;
        }
        throw new CapabilityError('AUTH_TEST_INVALID');
      }),
      'auth.assets.image': async (args) => {
        const input = args[0] as
          { response?: AuthRef; qrText?: unknown } | undefined;
        if (!input) throw new CapabilityError('AUTH_IMAGE_INVALID');
        if (input.qrText !== undefined && input.qrText !== null) {
          // qrText may come from a sealed runtime value (for example a URL read
          // from a login API response), so resolve references before encoding.
          const resolved = resolve(session, input.qrText as never, []);
          const text =
            typeof resolved === 'string' ? resolved : canonical(resolved);
          if (!text || !text.isWellFormed() || text.length > authSessionLimits.qrTextCharacters)
            throw new CapabilityError('AUTH_IMAGE_INVALID');
          const image = await QRCode.toBuffer(text, {
            type: 'png',
            margin: 1,
            width: 320,
          });
          const saved = await (options.temporaryAssets ?? options.assets).save({
            bytes: image,
            contentType: 'image/png',
            sourceUrl: publicBase,
          });
          return {
            assetId: saved.assetId,
            resourceUri: `${options.temporaryAssets ? 'omniweaver://assets/temporary' : 'omniweaver://assets/permanent'}/${saved.assetId}`,
            mimeType: saved.contentType,
          };
        }
        const entry = getRef(session, input.response);
        if (!entry.raw || !entry.contentType?.startsWith('image/'))
          throw new CapabilityError('AUTH_IMAGE_INVALID');
        const saved = await (options.temporaryAssets ?? options.assets).save({
          bytes: entry.raw,
          contentType: entry.contentType,
          sourceUrl: publicBase,
        });
        return {
          assetId: saved.assetId,
          resourceUri: `${options.temporaryAssets ? 'omniweaver://assets/temporary' : 'omniweaver://assets/permanent'}/${saved.assetId}`,
          mimeType: saved.contentType,
        };
      },
      'auth.cookies.capture': async (args) => {
        const input = args[0] as { from?: AuthRef; output?: string };
        if (!input || typeof input.output !== 'string')
          throw new CapabilityError('AUTH_COOKIE_INVALID');
        let cookies: unknown;
        if (input.from) {
          const pageRef = getRef(session, input.from);
          if (pageRef.kind !== 'page')
            throw new CapabilityError('AUTH_COOKIE_INVALID');
          const browserSessionId = String(
            (pageRef.value as { sessionId?: string }).sessionId,
          );
          cookies = await session.browserScope?.command(
            'cookies',
            browserSessionId,
            {},
            executionBudget(session, 15_000).signal,
          );
        } else {
          const jar = await session.cookieJar.serialize();
          cookies = jar.cookies.flatMap((cookie) => {
            if (
              typeof cookie.key !== 'string' ||
              typeof cookie.domain !== 'string'
            )
              return [];
            const expires =
              typeof cookie.maxAge === 'number'
                ? Date.parse(String(cookie.creation)) + cookie.maxAge * 1000
                : typeof cookie.expires === 'string' &&
                    cookie.expires !== 'Infinity'
                  ? Date.parse(cookie.expires)
                  : Infinity;
            if (expires <= Date.now()) return [];
            const sameSite =
              cookie.sameSite === 'strict'
                ? 'Strict'
                : cookie.sameSite === 'lax'
                  ? 'Lax'
                  : 'None';
            return [
              {
                name: cookie.key,
                value: typeof cookie.value === 'string' ? cookie.value : '',
                domain: cookie.hostOnly
                  ? cookie.domain
                  : '.' + cookie.domain.replace(/^\./, ''),
                path: typeof cookie.path === 'string' ? cookie.path : '/',
                secure: Boolean(cookie.secure),
                httpOnly: Boolean(cookie.httpOnly),
                ...(cookie.sameSite ? { sameSite } : {}),
                ...(Number.isFinite(expires)
                  ? { expires: expires / 1000 }
                  : {}),
              },
            ];
          });
        }
        const filtered = filterCookies(
          session.connection.policy.cookieDomains,
          asJson(cookies),
        );
        return putRef(session, filtered, {
          secret: true,
          useAt: session.connection.policy.cookieDomains.map(
            (host) => `https://${host}`,
          ),
          kind: 'cookies',
          sources: candidateSources(session, filtered, 'browser_cookies_json'),
        });
      },
      'auth.credentials.normalize': async (args) => {
        const entry = getRef(session, args[0]);
        const format = String(args[1]);
        if (entry.requestAt) throw new CapabilityError('AUTH_REF_FORBIDDEN');
        if (
          !['secret', 'cookie_header', 'browser_cookies_json'].includes(format)
        )
          throw new CapabilityError('AUTH_CREDENTIAL_INVALID');
        const output = String(args[2]);
        const target = session.connection.credentialTargets.find(
          (item) => item.output === output,
        );
        if (!target)
          throw new CapabilityError('AUTH_CREDENTIAL_TARGET_MISSING');
        if (entry.protocolPrivate)
          throw new CapabilityError('AUTH_REF_FORBIDDEN');
        const normalized =
          format === 'browser_cookies_json'
            ? browserCookies(
                session.connection.policy.cookieDomains,
                target.useAt,
                entry.value,
              )
            : format === 'cookie_header' && Array.isArray(entry.value)
              ? entry.value
                  .filter(
                    (item) =>
                      item &&
                      typeof item === 'object' &&
                      typeof (item as { name?: unknown }).name === 'string' &&
                      typeof (item as { value?: unknown }).value === 'string',
                  )
                  .map(
                    (item) =>
                      `${(item as { name: string }).name}=${(item as { value: string }).value}`,
                  )
                  .join('; ')
              : entry.value;
        return putRef(session, normalized, {
          secret: true,
          useAt: target.useAt,
          kind: 'candidate',
          sources:
            entry.kind === 'cookies'
              ? entry.sources
              : candidateSources(session, normalized, format),
        });
      },
      'auth.credentials.verify': cap(
        async (args) =>
          (await checkCredentials(
            session,
            args[0] as unknown as AuthRequest,
            args[1] as unknown as AuthVerificationRule,
          )) as AuthRef,
      ),
      'auth.credentials.identify': cap(
        async (args) =>
          checkCredentials(
            session,
            args[0] as unknown as AuthRequest,
            args[1] as unknown as AuthVerificationRule,
            true,
          ) as Promise<AuthJson>,
      ),
      'auth.browser.open': cap(async (args) => {
        const input = args[0] as { url?: string; provider?: unknown };
        if (!input || typeof input.url !== 'string')
          throw new CapabilityError('AUTH_BROWSER_INVALID');
        const provider = browserProviderSchema
          .optional()
          .safeParse(input.provider);
        if (!provider.success)
          throw new CapabilityError('AUTH_BROWSER_INVALID');
        const origin = new URL(input.url).origin;
        if (!session.connection.policy.browserOrigins.includes(origin))
          throw new CapabilityError('AUTH_BROWSER_DENIED');
        if (!session.browserScope) {
          if (!options.browserRuntime)
            throw new CapabilityError('BROWSER_UNAVAILABLE');
          session.browserScope = options.browserRuntime.createScope({
            sourceUrl: input.url,
            assets: options.temporaryAssets ?? options.assets,
          });
        }
        const result = await session.browserScope.command(
          'open',
          null,
          {
            url: input.url,
            provider: provider.data,
            waitUntil: 'domcontentloaded',
          },
          executionBudget(session, 15_000).signal,
        );
        const page = putRef(session, result, {
          secret: false,
          useAt: [origin],
          kind: 'page',
        });
        session.browserRefs.add(page.ref);
        return page;
      }),
      'auth.browser.command': cap(async (args) => {
        const page = getRef(session, args[0]);
        if (page.kind !== 'page')
          throw new CapabilityError('AUTH_BROWSER_INVALID');
        if (!session.browserScope)
          throw new CapabilityError('BROWSER_UNAVAILABLE');
        const name = String(args[1]);
        const map: Record<string, string> = {
          navigate: 'goto',
          click: 'click',
          fill: 'fill',
          press: 'press',
          wait: 'waitFor',
          extract: 'extract',
          network: 'network',
          screenshot: 'screenshot',
        };
        if (!Object.hasOwn(map, name)) throw new CapabilityError('AUTH_BROWSER_INVALID');
        const command = map[name];
        const paramsInput = (args[2] ?? {}) as SecureValue;
        const secretFill = hasSecretRef(session, paramsInput);
        const params = resolve(session, paramsInput, page.useAt);
        if (name === 'navigate') {
          const target = (params as { url?: unknown }).url;
          if (
            typeof target !== 'string' ||
            !session.connection.policy.browserOrigins.includes(
              new URL(target).origin,
            )
          )
            throw new CapabilityError('AUTH_BROWSER_DENIED');
        }
        const browserSessionId = String(
          (page.value as { sessionId?: string }).sessionId,
        );
        if (
          name === 'fill' &&
          secretFill &&
          !session.connection.policy.secretPageOrigins.includes(page.useAt[0])
        )
          throw new CapabilityError('AUTH_PAGE_SECRET_DENIED');
        const credentialSources = await browserCredentialSources(session, page);
        const result = await session.browserScope.command(
          command,
          browserSessionId,
          params,
          executionBudget(session, 15_000).signal,
        );
        if (command === 'screenshot') {
          const asset = result as { assetId?: string };
          return {
            ref: putRef(session, result, {
              secret: false,
              useAt: page.useAt,
              kind: 'screenshot',
            }),
            status: 200,
            public: {
              ...(result as Record<string, AuthJson>),
              resourceUri: `${options.temporaryAssets ? 'omniweaver://assets/temporary' : 'omniweaver://assets/permanent'}/${asset.assetId}`,
            },
          };
        }
        return {
          ref: putRef(session, result, {
            secret: true,
            useAt: page.useAt,
            kind: 'browser',
            sources: credentialSources,
            observation: {
              status: 200,
              authority: page.useAt[0],
              publicPaths: [],
              publicValues: {},
              sources: credentialSources,
            },
          }),
          status: 200,
          public: null,
        };
      }),
      'auth.browser.evaluate': cap(async (args) => {
        const page = getRef(session, args[0]);
        if (page.kind !== 'page')
          throw new CapabilityError('AUTH_BROWSER_INVALID');
        const input = args[1] as { expression?: string; input?: SecureValue };
        if (
          !input ||
          typeof input.expression !== 'string' ||
          input.expression.length > 64 * 1024
        )
          throw new CapabilityError('AUTH_BROWSER_INVALID');
        if (!session.browserScope)
          throw new CapabilityError('BROWSER_UNAVAILABLE');
        const origin = page.useAt[0];
        if (!session.connection.policy.browserOrigins.includes(origin))
          throw new CapabilityError('AUTH_BROWSER_DENIED');
        const hasSecret = hasSecretRef(session, input.input ?? null);
        if (
          hasSecret &&
          !session.connection.policy.secretPageOrigins.includes(origin)
        )
          throw new CapabilityError('AUTH_PAGE_SECRET_DENIED');
        const value = resolve(session, input.input ?? null, page.useAt);
        const credentialSources = await browserCredentialSources(session, page);
        const result = await session.browserScope.command(
          'evaluateWithInput',
          String((page.value as { sessionId?: string }).sessionId),
          { expression: input.expression, input: value },
          executionBudget(session, 15_000).signal,
        );
        return {
          ref: putRef(session, result, {
            secret: true,
            useAt: page.useAt,
            kind: 'browser',
            sources: credentialSources,
            observation: {
              status: 200,
              authority: page.useAt[0],
              publicPaths: [],
              publicValues: {},
              sources: credentialSources,
            },
          }),
          status: 200,
          public: null,
        };
      }),
      'auth.browser.close': async (args) => {
        const page = getRef(session, args[0]);
        if (page.kind !== 'page' || !session.browserScope) return null;
        await session.browserScope.command(
          'close',
          String((page.value as { sessionId?: string }).sessionId),
          {},
          executionBudget(session, 15_000).signal,
        );
        session.browserRefs.delete((args[0] as AuthRef).ref);
        return null;
      },
      'auth.callbacks.create': async (args) => {
        const spec = args[0] as unknown as CallbackSpec;
        if (!spec || typeof spec.channel !== 'string')
          throw new CapabilityError('AUTH_CALLBACK_INVALID');
        if (
          spec.expectedIssuer &&
          !session.connection.policy.callbackIssuers.includes(
            spec.expectedIssuer,
          )
        )
          throw new CapabilityError('AUTH_CALLBACK_DENIED');
        const state = randomBytes(32).toString('base64url');
        const stateRef = putRef(session, state, {
          secret: false,
          useAt: [],
          kind: 'state',
        });
        const receiver = putRef(
          session,
          { channel: spec.channel },
          {
            secret: false,
            useAt: [],
            kind: 'receiver',
          },
        );
        for (const [existing, value] of customStates)
          if (
            value.connectionId === session.connection.id &&
            value.channel === spec.channel
          )
            customStates.delete(existing);
        session.callbacks.set(state, {
          state,
          spec,
          operation: `receiver:${state}`,
        });
        customStates.set(state, {
          sessionId: session.id,
          connectionId: session.connection.id,
          channel: spec.channel,
          expiresAt: session.expiresAt,
          spec,
        });
        return {
          receiver,
          url: `${publicBase}/api/auth/callback/custom/${encodeURIComponent(session.connection.id)}/${encodeURIComponent(spec.channel)}`,
          state: stateRef,
        };
      },
      'auth.links.create': async (args) => {
        const input = args[0] as {
          origin?: string;
          path?: string;
          query?: Record<string, SecureValue>;
        };
        if (!input || typeof input.origin !== 'string')
          throw new CapabilityError('AUTH_LINK_DENIED');
        if (!session.connection.policy.externalOrigins.includes(input.origin))
          throw new CapabilityError('AUTH_LINK_DENIED');
        const url = new URL(input.path ?? '/', input.origin);
        if (url.origin !== input.origin)
          throw new CapabilityError('AUTH_LINK_DENIED');
        for (const [key, value] of Object.entries(input.query ?? {})) {
          if (isRef(value)) {
            const entry = getRef(session, value);
            if (entry.secret)
              throw new CapabilityError('AUTH_LINK_SECRET_DENIED');
          }
          const resolved = resolve(session, value, []);
          if (scalar(resolved)) url.searchParams.set(key, String(resolved));
        }
        return url.href;
      },
      'auth.oauth2.begin': cap(async (args) => {
        const input = args[0] as {
          profile?: string;
          grant?: 'authorization_code' | 'device_code';
          scopes?: string[];
          parameters?: Record<string, string>;
        };
        if (!input || typeof input.profile !== 'string')
          throw new CapabilityError('AUTH_OAUTH_PROFILE_INVALID');
        const profile = session.connection.oauthProfiles.find(
          (item) => item.id === input.profile,
        );
        if (!profile) throw new CapabilityError('AUTH_OAUTH_PROFILE_INVALID');
        return beginOAuth(session, profile, input) as unknown as AuthJson;
      }),
      'auth.protocol.status': async (args) => {
        const operation = getRef(session, args[0]);
        if (operation.kind !== 'operation')
          throw new CapabilityError('AUTH_OPERATION_INVALID');
        const record = session.operations.get((args[0] as AuthRef).ref);
        const value = record ?? {
          status: (operation.value as { status?: ProtocolStatus['status'] })
            .status,
          result: (operation.value as { result?: string }).result,
          evidence: (operation.value as { evidence?: string }).evidence,
          errorCode: (operation.value as { errorCode?: string }).errorCode,
        };
        if (value.status === 'completed')
          return {
            status: 'completed',
            credentials: { ref: value.result! },
            evidence: { ref: value.evidence! },
          } as unknown as AuthJson;
        if (value.status === 'denied' || value.status === 'failed')
          return {
            status: value.status,
            errorCode: value.errorCode ?? 'AUTH_FAILED',
          } as unknown as AuthJson;
        return { status: 'pending' } as unknown as AuthJson;
      },
    };
  }

  const allowedFor = (session: LoginSession) => {
    const method = session.driver.definition.methods.find(
      (item) => item.id === session.method,
    );
    return new Set([
      ...session.driver.definition.requiredCapabilities,
      ...(method?.requiredCapabilities ?? []),
    ]);
  };
  function filterCapabilities(
    session: LoginSession,
    capabilities: Record<string, Capability>,
  ) {
    const allowed = allowedFor(session);
    const required: Record<string, string> = {
      'auth.application.credentials': 'application.credentials',
      'auth.compute': 'compute',
      'auth.http.request': 'http.request',
      'auth.crypto.digest': 'crypto.digest',
      'auth.crypto.hmac': 'crypto.hmac',
      'auth.assets.image': 'assets.image',
      'auth.cookies.capture': 'cookies.capture',
      'auth.credentials.normalize': 'credentials.normalize',
      'auth.credentials.verify': 'credentials.verify',
      'auth.credentials.identify': 'credentials.identify',
      'auth.browser.open': 'browser.open',
      'auth.browser.command': 'browser.command',
      'auth.browser.evaluate': 'browser.evaluate',
      'auth.callbacks.create': 'callbacks.create',
      'auth.links.create': 'links.create',
      'auth.protocol.status': 'protocol.status',
    };
    for (const [capability, requiredName] of Object.entries(required))
      if (!allowed.has(requiredName)) delete capabilities[capability];
    if (
      !allowed.has('oauth2.authorization_code') &&
      !allowed.has('oauth2.device_code')
    )
      delete capabilities['auth.oauth2.begin'];
    return capabilities;
  }
  async function perform(
    session: LoginSession,
    request: AuthRequest,
    timeoutMs?: number,
  ): Promise<{ ref: AuthRef; status: number; public: AuthJson }> {
    if (
      !request ||
      typeof request.grant !== 'string' ||
      typeof request.path !== 'string'
    )
      throw new CapabilityError('AUTH_REQUEST_INVALID');
    if (
      request.timeoutMs !== undefined &&
      (!Number.isInteger(request.timeoutMs) ||
        request.timeoutMs < 1 ||
        request.timeoutMs > 20000)
    )
      throw new CapabilityError('AUTH_REQUEST_INVALID');
    timeoutMs = Math.max(
      1,
      Math.min(
        timeoutMs ?? 20000,
        request.timeoutMs ?? 20000,
        (session.eventDeadline ?? Date.now() + 21000) - Date.now() - 500,
      ),
    );
    const grant = session.connection.policy.network.find(
      (item) => item.id === request.grant,
    );
    if (!grant) throw new CapabilityError('AUTH_REQUEST_DENIED');
    if (!grant.methods.includes(request.method))
      throw new CapabilityError('AUTH_REQUEST_METHOD_DENIED');
    const url = new URL(absolute(grant.origin, request.path));
    if (!pathAllowed(grant.pathPrefix, url.pathname))
      throw new CapabilityError('AUTH_REQUEST_DENIED');
    const requestAt = requestAtFor(session, request as unknown as SecureValue);
    if (
      requestAt &&
      (request.method !== 'POST' || !requestAt.includes(url.href))
    )
      throw new CapabilityError('AUTH_DESTINATION_DENIED');
    const headers: Record<string, string> = {};
    if (request.oauth2 !== undefined) {
      const bundle = getRef(session, request.oauth2);
      if (bundle.kind !== 'oauth_bundle' || !bundle.protocolPrivate)
        throw new CapabilityError('AUTH_REF_FORBIDDEN');
      if (!bundle.useAt.includes(url.origin))
        throw new CapabilityError('AUTH_DESTINATION_DENIED');
      if (url.protocol !== 'https:')
        throw new CapabilityError('AUTH_HTTPS_REQUIRED');
      if (
        Object.keys(request.headers ?? {}).some(
          (name) => name.toLowerCase() === 'authorization',
        )
      )
        throw new CapabilityError('AUTH_REQUEST_INVALID');
      const value = bundle.value;
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        typeof value.access_token !== 'string' ||
        !/^[A-Za-z0-9\-._~+/]+=*$/.test(value.access_token) ||
        (value.token_type !== undefined &&
          String(value.token_type).toLowerCase() !== 'bearer')
      )
        throw new CapabilityError('AUTH_CREDENTIAL_INVALID');
      headers.authorization = 'Bearer ' + value.access_token;
    }
    for (const [name, value] of Object.entries(request.headers ?? {})) {
      if (
        ['host', 'content-length', 'connection', 'transfer-encoding'].includes(
          name.toLowerCase(),
        )
      )
        throw new CapabilityError('AUTH_REQUEST_INVALID');
      const resolved = resolve(session, value, [url.origin], false, url.href);
      if (scalar(resolved)) headers[name] = String(resolved);
    }
    if (request.cookies) {
      const cookies = getRef(session, request.cookies);
      resolve(session, request.cookies, [url.origin], false, url.href);
      if (cookies.secret && url.protocol !== 'https:')
        throw new CapabilityError('AUTH_HTTPS_REQUIRED');
      const formatted = requestCookieHeader(cookies.value, url);
      if (formatted) headers.cookie = formatted;
    } else if (
      session.connection.policy.cookieDomains.length &&
      !Object.keys(headers).some((name) => name.toLowerCase() === 'cookie')
    ) {
      const jar = await session.cookieJar.getCookies(url.href);
      const allowed = filterCookies(
        session.connection.policy.cookieDomains,
        jar.map((cookie) => ({
          name: cookie.key,
          value: cookie.value,
          domain: cookie.domain ?? '',
        })),
      ) as Array<{ name: string; value: string }>;
      if (allowed.length)
        headers.cookie = allowed
          .map((cookie) => `${cookie.name}=${cookie.value}`)
          .join('; ');
    }
    const query = new URLSearchParams(url.search);
    for (const [name, value] of Object.entries(request.query ?? {})) {
      const resolved = resolve(session, value, [url.origin], false, url.href);
      if (scalar(resolved)) query.set(name, String(resolved));
    }
    url.search = query.toString();
    // Query templates can change the final URL after headers were resolved.
    // Endpoint-bound application secrets must stay at the exact approved URL.
    if (requestAt && !requestAt.includes(url.href))
      throw new CapabilityError('AUTH_DESTINATION_DENIED');
    let body: string | undefined;
    let contentType: string | undefined;
    if (request.form) {
      const form = new URLSearchParams();
      for (const [name, value] of Object.entries(request.form)) {
        const resolved = resolve(session, value, [url.origin], false, url.href);
        if (scalar(resolved)) form.set(name, String(resolved));
      }
      body = form.toString();
      contentType = 'application/x-www-form-urlencoded';
    } else if (request.json !== undefined) {
      body = JSON.stringify(
        resolve(session, request.json, [url.origin], false, url.href),
      );
      contentType = 'application/json';
    } else if (request.body !== undefined) {
      const value = resolve(
        session,
        request.body,
        [url.origin],
        false,
        url.href,
      );
      body = typeof value === 'string' ? value : canonical(value);
    }
    if (contentType) headers['content-type'] = contentType;
    if (
      (hasSecretRef(session, (request.headers ?? {}) as SecureValue) ||
        (request.json !== undefined && hasSecretRef(session, request.json)) ||
        (request.form !== undefined && hasSecretRef(session, request.form)) ||
        (request.query !== undefined && hasSecretRef(session, request.query)) ||
        (request.body !== undefined && hasSecretRef(session, request.body))) &&
      url.protocol !== 'https:'
    )
      throw new CapabilityError('AUTH_HTTPS_REQUIRED');
    const requestFn = await requestFor(session.connection, {
      maxTextBytes: 8 * 1024 * 1024,
      maxBinaryBytes: 16 * 1024 * 1024,
      timeoutMs: 20_000,
      // An approved grant is an exact destination boundary, not redirect authority.
      maxRedirects: 0,
    });
    const signal = executionBudget(session, timeoutMs ?? 20_000).signal;
    const abortError = () =>
      new CapabilityError(
        stopping.signal.aborted ||
          session.lifetime.signal.aborted ||
          session.eventAbort?.signal.aborted
          ? 'AUTH_CANCELLED'
          : 'HTTP_TIMEOUT',
      );
    const response = await requestFn(
      url.href,
      {
        method: request.method,
        headers,
        body,
        binary: true,
        maxBytes: 16 * 1024 * 1024,
      },
      signal,
    ).catch((error) => {
      if (signal.aborted) throw abortError();
      throw error;
    });
    if (signal.aborted) throw abortError();
    const responseCookies = session.cookieJar;
    for (const cookie of response.setCookies) {
      try {
        await responseCookies.setCookie(cookie, response.url);
      } catch {
        // Ignore malformed third-party cookies.
      }
    }
    if (signal.aborted) throw abortError();
    checkRefBudget(session, response.body.byteLength);
    const text = response.body.toString('utf8');
    let parsed: AuthJson = text;
    try {
      parsed = JSON.parse(text) as AuthJson;
    } catch {
      // text response
    }
    const publicValue: Record<string, AuthJson> = {};
    for (const path of grant.publicResponsePaths) {
      if (!path) continue;
      try {
        const value = pointer(parsed, path);
        if (value !== undefined) publicValue[path] = asJson(value);
      } catch {
        // Missing public field is omitted.
      }
    }
    const entry = putRef(session, parsed, {
      secret: true,
      useAt: [url.origin],
      kind: 'response',
      observation: {
        status: response.status,
        authority: url.origin,
        publicPaths: grant.publicResponsePaths,
        publicValues: publicValue,
        sources: sourcesOf(
          session,
          {
            headers: request.headers,
            query: request.query,
            form: request.form,
            json: request.json,
            body: request.body,
            cookies: request.cookies,
            oauth2: request.oauth2,
          },
          true,
        ),
      },
      raw: response.body,
      contentType: response.headers['content-type'] ?? 'text/plain',
    });
    return { ref: entry, status: response.status, public: publicValue };
  }

  function resolveTargets(
    session: LoginSession,
    credentials: Record<string, AuthRef>,
  ) {
    const method = session.driver.definition.methods.find(
      (item) => item.id === session.method,
    );
    if (!method) throw new CollectionError('AUTH_METHOD_NOT_FOUND');
    for (const output of Object.keys(credentials))
      if (!method.outputs.includes(output))
        throw new CollectionError('AUTH_CREDENTIAL_OUTPUT_INVALID');
    const values: CredentialCommitValue[] = [];
    for (const output of method.outputs) {
      const ref = credentials[output];
      const targets = session.connection.credentialTargets.filter(
        (item) => item.output === output,
      );
      if (!targets.length) {
        const required = session.driver.definition.outputs.find(
          (item) => item.name === output,
        )?.required;
        if (required)
          throw new CollectionError('AUTH_CREDENTIAL_TARGET_MISSING');
        continue;
      }
      if (!ref) {
        const required = session.driver.definition.outputs.find(
          (item) => item.name === output,
        )?.required;
        if (required && session.mode !== 'refresh')
          throw new CollectionError('AUTH_CREDENTIAL_MISSING');
        continue;
      }
      const entry = getRef(session, ref);
      if (entry.requestAt) throw new CollectionError('AUTH_REF_FORBIDDEN');
      const raw = entry.value;
      for (const target of targets) {
        values.push({
          output,
          secretName: target.secretName,
          format: target.format,
          value:
            target.format === 'browser_cookies_json'
              ? cookieJsonValue(raw)
              : target.format === 'cookie_header'
                ? Array.isArray(raw)
                  ? raw
                      .filter((item) => item && typeof item === 'object')
                      .map((item) => {
                        const cookie = item as Record<string, AuthJson>;
                        return `${cookie.name}=${cookie.value}`;
                      })
                      .join('; ')
                  : typeof raw === 'string'
                    ? raw
                    : canonical(raw)
                : target.format === 'oauth2'
                  ? typeof raw === 'string'
                    ? raw
                    : JSON.stringify(raw)
                  : typeof raw === 'string'
                    ? raw
                    : canonical(raw),
          useAt: target.useAt,
        });
      }
    }
    return { method, values };
  }

  async function commit(
    session: LoginSession,
    output: Extract<AuthOutput, { outcome: 'complete' }>,
  ) {
    if (['cancelled', 'expired', 'failed', 'succeeded'].includes(session.status))
      return;
    if (output.refresh !== undefined) {
      const recipe = authRefreshSchema.safeParse(output.refresh);
      const hasSessionReference = (value: unknown): boolean => {
        if (typeof value === 'string') return session.refs.has(value);
        if (!value || typeof value !== 'object') return false;
        return Object.values(value).some(hasSessionReference);
      };
      if (!recipe.success || hasSessionReference(recipe.data.data))
        throw new CollectionError('AUTH_DRIVER_OUTPUT_INVALID');
    }
    const verification = output.verification?.status;
    if (verification !== 'verified' && verification !== 'unverified')
      throw new CollectionError('AUTH_DRIVER_OUTPUT_INVALID');
    if (verification === 'verified') {
      const evidence = getRef(
        session,
        (output.verification as { evidence: AuthRef }).evidence,
      );
      if (evidence.kind !== 'evidence')
        throw new CollectionError('AUTH_EVIDENCE_INVALID');
      assertEvidenceBinding(session, evidence, output);
    }
    const method = session.driver.definition.methods.find(
      (item) => item.id === session.method,
    )!;
    if (method.verification === 'required' && verification !== 'verified')
      throw new CollectionError('AUTH_VERIFICATION_REQUIRED');
    const identity = await accountIdentity(session, output);
    if (['cancelled', 'expired', 'failed', 'succeeded'].includes(session.status))
      return;
    const finish = async () => {
      if (
        ['cancelled', 'expired', 'failed', 'succeeded'].includes(session.status)
      )
        return;
      if (Date.now() >= session.deadline) {
        cancelSession(session, 'expired');
        return;
      }
      if (session.mode === 'verify') {
        session.persistence = (async () => {
          await options.store.markVerified(
            session.connection,
            verification === 'verified',
            identity,
            session.accountName,
          );
          session.status = 'succeeded';
          session.result = {
            credentialsSaved: true,
            identity:
              identity || session.connection.accountKey
                ? 'identified'
                : 'unknown',
            verification: verification === 'verified' ? 'verified' : 'unverified',
            connectionId: session.connection.id,
            savedAt: nowIso(),
          };
          session.finishedAt = Date.now();
        })();
        await session.persistence;
        await cleanup(session, true);
        return;
      }
      const { values } = resolveTargets(session, output.credentials);
      if (values.some((value) => isMaskedSecret(value.value)))
        throw new CollectionError('AUTH_CREDENTIAL_MASKED');
      if (
        session.mode === 'login' &&
        !session.draft &&
        session.connection.accountKey &&
        !identity &&
        !session.identityResetConfirmed
      ) {
        session.pendingCommit = output;
        if (session.timer) clearTimeout(session.timer);
        session.timer = undefined;
        session.interaction = validateDraft(session, {
          title: '无法确认本次登录的账号',
          blocks: [
            {
              type: 'text',
              text: '本次登录未能识别账号，尚未覆盖原凭据。你可以另存为独立记录；若选择替换，原账号身份和用户名会被清除，关联来源将使用本次凭据。关闭窗口会保留原记录。',
            },
          ],
          fields: [],
          actions: [
            {
              id: 'identity-save-new',
              label: '另存为独立记录',
              submitFields: [],
            },
            {
              id: 'identity-replace',
              label: '替换并清除原身份',
              submitFields: [],
            },
          ],
        });
        session.status = 'waiting_user';
        return;
      }
      let expiresAt: string | undefined;
      for (const value of values) {
        if (value.format !== 'oauth2') continue;
        try {
          const bundle = JSON.parse(value.value) as { expires_at?: unknown };
          if (typeof bundle.expires_at === 'string')
            expiresAt = bundle.expires_at;
        } catch {
          // A custom oauth2-shaped output may not be JSON; it is still stored.
        }
      }
      const existing = identity
        ? (await options.store.listConnections()).find(
            (item) =>
              item.id !== session.connection.id &&
              item.driverKey === session.connection.driverKey &&
              item.authContextKey === session.connection.authContextKey &&
              item.accountKey === identity,
          )
        : undefined;
      if (existing && !session.draft)
        throw new CollectionError('AUTH_ACCOUNT_EXISTS');
      if (
        ['cancelled', 'expired', 'failed', 'succeeded'].includes(session.status)
      )
        return;
      if (Date.now() >= session.deadline) {
        cancelSession(session, 'expired');
        return;
      }
      const identityLock = existing
        ? options.locks.acquire(`auth:${existing.id}`, 'credential replacement')
        : undefined;
      session.persistence = (async () => {
        try {
          const committedId = await options.store.commitCredentials({
            connection: session.connection,
            driver: session.driver,
            method: session.method,
            values,
            draft: session.draft,
            accountKey: identity,
            accountName: session.accountName,
            partial: session.mode === 'refresh',
            allowIdentityReset: session.identityResetConfirmed,
            verification: verification === 'verified' ? 'verified' : 'unverified',
            metadata: output.refresh
              ? {
                  refresh: output.refresh.data,
                  notBefore: output.refresh.notBefore,
                }
              : undefined,
            expiresAt,
          });
          if (session.draft) {
            drafts.delete(session.connection.id);
            // The transaction's returned ID confirms the write. A follow-up read
            // cannot turn that committed result into a failed login.
            session.connection =
              existing?.id === committedId
                ? existing
                : { ...session.connection, id: committedId };
          }
          session.status = 'succeeded';
          session.result = {
            credentialsSaved: true,
            identity:
              identity ||
              (session.mode === 'refresh' && session.connection.accountKey)
                ? 'identified'
                : 'unknown',
            verification: verification === 'verified' ? 'verified' : 'unverified',
            connectionId: committedId,
            savedAt: nowIso(),
          };
          session.finishedAt = Date.now();
        } finally {
          identityLock?.release();
        }
      })();
      await session.persistence;
      await cleanup(session, true);
    };
    if (!identity) return finish();
    // Database convergence can select a connection created by another draft.
    // Keep its identity lookup and completion in one owned serial section.
    const key = canonical([
      session.connection.driverKey,
      session.connection.authContextKey,
      identity,
    ]);
    const pending = (identityCommits.get(key) ?? Promise.resolve()).then(finish);
    const settled = pending.then(
      () => {},
      () => {},
    );
    identityCommits.set(key, settled);
    try {
      await pending;
    } finally {
      if (identityCommits.get(key) === settled) identityCommits.delete(key);
    }
  }

  function dispatchEvent(session: LoginSession, event: AuthEvent) {
    const next = session.dispatch.then(
      () => runEvent(session, event),
      () => runEvent(session, event),
    );
    session.dispatch = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function executionBudget(session: LoginSession, maxMs: number) {
    const remaining = Math.max(
      1,
      Math.min(
        maxMs,
        session.deadline - Date.now(),
        (session.eventDeadline ?? Date.now() + maxMs) - Date.now(),
      ),
    );
    const deadline = AbortSignal.timeout(remaining);
    return {
      waitForCapacity: true,
      signal: session.eventAbort
        ? AbortSignal.any([
            stopping.signal,
            session.lifetime.signal,
            session.eventAbort.signal,
            deadline,
          ])
        : AbortSignal.any([stopping.signal, session.lifetime.signal, deadline]),
    };
  }

  async function computeInSession(
    session: LoginSession,
    prepared: PreparedCode,
    input: AuthJson,
    capabilities: Record<string, Capability>,
    maxMs = 5000,
  ): Promise<AuthJson> {
    if (
      session.computeCalls >= 100 ||
      session.computeMs >= 10_000 ||
      Buffer.byteLength(canonical(input)) > 256 * 1024
    )
      throw new CapabilityError('AUTH_COMPUTE_LIMIT');
    session.computeCalls++;
    const timeoutMs = Math.min(maxMs, 10_000 - session.computeMs);
    const started = Date.now();
    let result: AuthJson;
    try {
      result = await runComputation({
        prepared,
        ...executionBudget(session, timeoutMs),
        input: { input, now: nowIso() },
        contextFactory: computationContextFactory,
        capabilities,
        limits: {
          timeoutMs,
          maxCalls: 10,
          maxMessageChars: 512 * 1024,
          memoryBytes: 256 * 1024 * 1024,
        },
      });
    } catch (error) {
      if (
        stopping.signal.aborted ||
        session.lifetime.signal.aborted ||
        session.eventAbort?.signal.aborted
      )
        throw new CapabilityError('AUTH_CANCELLED');
      throw new CapabilityError(
        error instanceof Error &&
          /^(EXECUTION_(TIMEOUT|LIMIT|CANCELLED)\b|SANDBOX_TIMEOUT\b|AUTH_COMPUTE_LIMIT$)/.test(
            error.message,
          )
          ? 'AUTH_COMPUTE_LIMIT'
          : 'AUTH_COMPUTE_FAILED',
      );
    } finally {
      session.computeMs += Date.now() - started;
    }
    if (
      session.computeMs > 10_000 ||
      Buffer.byteLength(canonical(result)) > 256 * 1024
    )
      throw new CapabilityError('AUTH_COMPUTE_LIMIT');
    return result;
  }

  async function runEvent(session: LoginSession, event: AuthEvent) {
    if (['succeeded', 'failed', 'expired', 'cancelled'].includes(session.status))
      return;
    if (session.eventCount++ >= 512) {
      failSession(session, 'AUTH_RESOURCE_LIMIT', '登录事件过多');
      return;
    }
    if (Date.now() > session.deadline) {
      cancelSession(session, 'expired');
      return;
    }
    session.status = 'validating';
    session.computeMs = 0;
    try {
      if (session.pendingCommit) {
        if (event.type !== 'input') {
          session.status = 'waiting_user';
          return;
        }
        const output = session.pendingCommit;
        session.pendingCommit = undefined;
        if (event.actionId === 'identity-save-new') {
          session.connection = {
            ...session.connection,
            id: randomUUID(),
            accountKey: null,
            accountName: null,
          };
          session.draft = true;
        } else if (event.actionId === 'identity-replace') {
          session.identityResetConfirmed = true;
        } else throw new CapabilityError('INTERACTION_STALE');
        await commit(session, output);
        return;
      }
      session.eventDeadline = Date.now() + 30_000;
      session.eventAbort = new AbortController();
      const pending = new Set<Promise<AuthJson>>();
      const capabilities: Record<string, Capability> = {};
      for (const [name, capability] of Object.entries(
        filterCapabilities(session, capabilitiesFor(session)),
      )) {
        capabilities[name] = (args, signal) => {
          const operation = Promise.resolve().then(() => {
            if (
              session.resourceLimitHit ||
              ++session.hostCalls > authSessionLimits.hostCalls
            ) {
              session.resourceLimitHit = true;
              throw new CapabilityError('AUTH_RESOURCE_LIMIT');
            }
            return capability(args, signal);
          });
          pending.add(operation);
          operation.then(
            () => pending.delete(operation),
            () => pending.delete(operation),
          );
          return operation;
        };
      }
      const output = await runCode({
        prepared: session.prepared,
        ...executionBudget(session, 30_000),
        input: {
          event: event as unknown as AuthJson,
          state: session.state,
          method: session.method,
          params: session.connection.params as AuthJson,
          now: nowIso(),
        },
        contextFactory: authContextFactory,
        capabilities,
        limits: {
          timeoutMs: 30_000,
          maxCalls: 100,
          maxMessageChars: 512 * 1024,
          memoryBytes: 256 * 1024 * 1024,
        },
      }).finally(async () => {
        while (pending.size) await Promise.allSettled([...pending]);
      });
      if (session.resourceLimitHit)
        throw new CapabilityError('AUTH_RESOURCE_LIMIT');
      if (
        ['cancelled', 'expired', 'failed', 'succeeded'].includes(session.status)
      )
        return;
      if (Date.now() >= session.deadline) {
        cancelSession(session, 'expired');
        return;
      }
      const value = output as unknown as AuthOutput;
      if (Buffer.byteLength(canonical(output)) > authEventOutputBytes)
        throw new CapabilityError('AUTH_RESOURCE_LIMIT');
      if (
        !value ||
        typeof value !== 'object' ||
        !['wait', 'complete', 'fail'].includes(
          (value as { outcome?: string }).outcome ?? '',
        )
      )
        throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
      if (value.outcome === 'fail') {
        if (typeof value.code !== 'string' || typeof value.message !== 'string')
          throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
        const code = value.code || 'AUTH_FAILED';
        const safeCode = redact(session, code, 1);
        let details: Record<string, string | number | boolean> | undefined;
        if (value.details !== undefined) {
          if (
            !value.details ||
            typeof value.details !== 'object' ||
            Array.isArray(value.details)
          )
            throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
          details = Object.fromEntries(
            Object.entries(value.details).map(([key, detail]) => {
              if (
                typeof detail !== 'string' &&
                typeof detail !== 'boolean' &&
                !(typeof detail === 'number' && Number.isFinite(detail))
              )
                throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
              return [
                redact(session, key, 1),
                typeof detail === 'string' ? redact(session, detail, 1) : detail,
              ];
            }),
          );
        }
        failSession(
          session,
          safeCode === code ? textPrefix(safeCode, 128) : 'AUTH_FAILED',
          textPrefix(redact(session, value.message || '登录步骤失败', 1), 1000),
          details,
        );
        return;
      }
      if (value.outcome === 'complete') {
        await commit(session, value);
        return;
      }
      session.state = asJson(value.state);
      session.error = undefined;
      if (Buffer.byteLength(canonical(session.state), 'utf8') > 64 * 1024)
        throw new CapabilityError('AUTH_STATE_LIMIT');
      if (value.clearInteraction) {
        if (session.interaction) session.interaction.consumed = true;
        session.interaction = null;
      }
      if (value.interaction) {
        if (session.interaction) session.interaction.consumed = true;
        session.interaction = validateDraft(session, value.interaction);
        session.status = 'waiting_user';
      } else if (session.interaction?.consumed) {
        session.interaction = null;
        session.status = 'validating';
      } else if (!session.interaction) {
        session.status = 'validating';
      } else {
        session.status = 'waiting_user';
      }
      if (value.wake) {
        if (
          typeof value.wake.afterMs !== 'number' ||
          value.wake.afterMs < 1000 ||
          value.wake.afterMs > 60_000
        )
          throw new CapabilityError('AUTH_WAKE_INVALID');
        scheduleTimer(session, value.wake.key, value.wake.afterMs);
      }
      const progressing =
        session.interaction ||
        session.timer ||
        [...session.callbacks.values()].length > 0 ||
        [...session.operations.values()].some((op) => op.status === 'pending');
      if (!progressing) throw new CapabilityError('AUTH_DRIVER_OUTPUT_INVALID');
    } catch (error) {
      if (error instanceof CapabilityError && error.message === 'AUTH_CANCELLED')
        return;
      const code = driverErrorCode(error);
      failSession(
        session,
        code,
        describeAuthFailure(code, !!session.browserScope),
      );
    } finally {
      session.eventAbort?.abort();
      session.eventAbort = undefined;
    }
  }

  function scheduleTimer(session: LoginSession, key: string, afterMs: number) {
    if (session.timer) clearTimeout(session.timer);
    session.timerKey = key;
    session.timer = setTimeout(() => {
      session.timer = undefined;
      if (!['waiting_user', 'validating'].includes(session.status)) return;
      void dispatchEvent(session, { type: 'timer', key });
    }, afterMs);
    session.timer.unref?.();
  }

  // The application chooses the wire shape. Only this host boundary can
  // resolve the client's secret, insert protected values and send the body.
  async function requestToken(
    connection: AuthConnectionRecord,
    profile: OAuthProfile,
    values: Record<string,string>,
    encoding: 'form' | 'json',
    session?: LoginSession,
  ) {
    assertAvailable();
    const form = new URLSearchParams({...values,client_id:profile.clientId});
    const headers: Record<string,string> = {
      'content-type':encoding==='json'?'application/json':'application/x-www-form-urlencoded',
    };
    if (profile.clientAuthentication !== 'none') {
      const secret = profile.clientSecretName
        ? await options.store.getApplicationSecret(connection.driverKey,profile.clientSecretName)
        : undefined;
      if (!secret) throw new CollectionError('AUTH_OAUTH_SECRET_MISSING');
      if (profile.clientAuthentication === 'client_secret_basic')
        headers.authorization=oauthBasic(profile.clientId,secret);
      else form.set('client_secret',secret);
    }
    for (const [key,value] of Object.entries(profile.tokenParameters ?? {})) {
      if (form.has(key)) throw new CollectionError('AUTH_OAUTH_PROFILE_INVALID');
      form.set(key,value);
    }
    assertAvailable();
    return protocolRequest(connection,profile.tokenEndpoint,{
      method:'POST',
      headers,
      body:encoding==='json'?JSON.stringify(Object.fromEntries(form)):form.toString(),
    },session);
  }

  async function beginOAuth(
    session: LoginSession,
    profile: OAuthProfile,
    input: {
      grant?: 'authorization_code' | 'device_code';
      scopes?: string[];
      parameters?: Record<string, string>;
    },
  ): Promise<{ operation: AuthRef; blocks: DisplayBlock[] }> {
    const grant = input.grant ?? 'authorization_code';
    if (!['authorization_code', 'device_code'].includes(grant))
      throw new CapabilityError('AUTH_OAUTH_PROFILE_INVALID');
    if (!allowedFor(session).has(`oauth2.${grant}`))
      throw new CapabilityError('AUTH_OAUTH_GRANT_DENIED');
    const scopes = input.scopes ?? profile.scopes;
    if (scopes.some((scope) => !profile.scopes.includes(scope)))
      throw new CapabilityError('AUTH_OAUTH_SCOPE_DENIED');
    // Pin the format before showing a link. Updating the installed rule
    // must not rewrite an in-progress callback or device poll.
    const exchange = options.exchange
      ? await options.exchange({
          tokenHost:new URL(profile.tokenEndpoint).hostname,
          profileId:profile.id,
          grant,
        },session.lifetime.signal)
      : undefined;
    assertAvailable();
    session.lifetime.signal.throwIfAborted();
    if (exchange && Object.keys(profile.tokenParameters ?? {}).some(key =>
        key.toLowerCase()===exchange.codeField.toLowerCase()))
      throw new CapabilityError('AUTH_OAUTH_PROFILE_INVALID');
    const operation = putRef(
      session,
      { status: 'pending' },
      {
        secret: false,
        useAt: [],
        kind: 'operation',
      },
    );
    const record: OperationRecord = {
      ref: operation.ref,
      kind: grant === 'device_code' ? 'device' : 'oauth',
      profile,
      exchange,
      status: 'pending',
      expiresAt: session.expiresAt,
    };
    session.operations.set(operation.ref, record);
    if (grant === 'device_code') {
      if (!profile.deviceAuthorizationEndpoint)
        throw new CapabilityError('AUTH_OAUTH_PROFILE_INVALID');
      const deviceForm = new URLSearchParams({
        client_id: profile.clientId,
        scope: scopes.join(' '),
      });
      const deviceHeaders: Record<string, string> = {
        'content-type': 'application/x-www-form-urlencoded',
      };
      if (profile.clientAuthentication !== 'none') {
        const secret = profile.clientSecretName
          ? await options.store.getApplicationSecret(
              session.driver.key,
              profile.clientSecretName,
            )
          : undefined;
        if (!secret) throw new CapabilityError('AUTH_OAUTH_SECRET_MISSING');
        if (profile.clientAuthentication === 'client_secret_basic')
          deviceHeaders.authorization = oauthBasic(profile.clientId, secret);
        else deviceForm.set('client_secret', secret);
      }
      const response = await protocolRequest(
        session.connection,
        profile.deviceAuthorizationEndpoint,
        {
          method: 'POST',
          headers: deviceHeaders,
          body: deviceForm.toString(),
          signal: executionBudget(session, 15_000).signal,
        },
        session,
      );
      const data = (await response.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (
        !response.ok ||
        typeof data.device_code !== 'string' ||
        !data.device_code ||
        typeof data.user_code !== 'string' ||
        !data.user_code ||
        typeof data.verification_uri !== 'string' ||
        !data.verification_uri ||
        (data.verification_uri_complete !== undefined &&
          (typeof data.verification_uri_complete !== 'string' ||
            !data.verification_uri_complete)) ||
        !Number.isSafeInteger(data.expires_in) ||
        Number(data.expires_in) <= 0 ||
        (data.interval !== undefined &&
          (!Number.isSafeInteger(data.interval) || Number(data.interval) <= 0))
      )
        throw new CapabilityError('AUTH_OAUTH_DEVICE_FAILED');
      record.deviceCode = data.device_code;
      record.intervalMs = Number(data.interval ?? 5) * 1000;
      record.expiresAt = Math.min(
        session.expiresAt,
        Date.now() + Number(data.expires_in) * 1000,
      );
      session.expiresAt = record.expiresAt;
      session.deadline = Math.min(session.deadline, record.expiresAt);
      const userCode = data.user_code;
      const verifyUrl =
        typeof data.verification_uri_complete === 'string'
          ? data.verification_uri_complete
          : data.verification_uri;
      const blocks: DisplayBlock[] = [
        { type: 'text', text: '在授权页面输入设备码完成登录。' },
        { type: 'code', text: userCode, label: '设备码', copyable: true },
        ...(verifyUrl
          ? [
              {
                type: 'link' as const,
                href: verifyUrl,
                label: '打开授权页面',
                purpose: 'authorize' as const,
              },
            ]
          : []),
      ];
      scheduleDevicePoll(session, record);
      return { operation, blocks };
    }
    if (!profile.authorizationEndpoint)
      throw new CapabilityError('AUTH_OAUTH_PROFILE_INVALID');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const redirectUri = `${publicBase}/api/auth/callback/oauth2/${encodeURIComponent(session.connection.id)}/${encodeURIComponent(profile.id)}`;
    const url = new URL(profile.authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', profile.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    if (profile.scopes.length) url.searchParams.set('scope', scopes.join(' '));
    for (const [key, value] of Object.entries(input.parameters ?? {}))
      if (profile.allowedParameters.includes(key))
        url.searchParams.set(key, value);
    record.state = state;
    record.verifier = verifier;
    record.redirectUri = redirectUri;
    if (profile.oidc) {
      record.nonce = randomBytes(24).toString('base64url');
      url.searchParams.set('nonce', record.nonce);
    }
    oauthStates.set(state, {
      sessionId: session.id,
      connectionId: session.connection.id,
      profileId: profile.id,
      verifier,
      redirectUri,
      operation: operation.ref,
      createdAt: Date.now(),
    });
    return {
      operation,
      blocks: [
        { type: 'text', text: '打开授权页面完成登录，完成后会自动返回平台。' },
        {
          type: 'link',
          href: url.href,
          label: '打开授权页面',
          purpose: 'authorize',
        },
      ],
    };
  }

  function scheduleDevicePoll(
    session: LoginSession,
    operation: OperationRecord,
  ) {
    const active = () =>
      ['waiting_user', 'validating'].includes(session.status) &&
      operation.status === 'pending' &&
      !session.lifetime.signal.aborted;
    const expire = () => {
      operation.status = 'failed';
      operation.errorCode = 'expired_token';
      cancelSession(session, 'expired');
    };
    const arm = () => {
      if (!active()) return;
      const due = Math.min(
        operation.expiresAt,
        Date.now() + (operation.intervalMs ?? 5000),
      );
      const wake = () => {
        operation.timer = undefined;
        if (!active()) return;
        const remaining = due - Date.now();
        if (remaining > 0) {
          operation.timer = setTimeout(wake, remaining);
          operation.timer.unref?.();
        } else void run();
      };
      operation.timer = setTimeout(wake, Math.max(0, due - Date.now()));
      operation.timer.unref?.();
    };
    const run = async () => {
      if (!active()) return;
      if (Date.now() >= operation.expiresAt) {
        expire();
        return;
      }
      try {
        const response = await requestToken(
          session.connection,operation.profile,{
            grant_type:'urn:ietf:params:oauth:grant-type:device_code',
            [operation.exchange?.codeField ?? 'device_code']:operation.deviceCode!,
          },operation.exchange?.encoding ?? 'form',session,
        );
        const data = (await response.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        if (!active()) return;
        if (Date.now() >= operation.expiresAt) {
          expire();
          return;
        }
        if (response.status === 429 || response.status >= 500)
          throw new Error('OAUTH_RETRY');
        if (
          data.error === 'authorization_pending' ||
          data.error === 'slow_down'
        ) {
          if (data.error === 'slow_down')
            operation.intervalMs = (operation.intervalMs ?? 5000) + 5000;
          arm();
          return;
        }
        if (data.error) {
          operation.status = 'failed';
          operation.errorCode = String(data.error);
          putRef(
            session,
            { error: String(data.error) },
            {
              secret: false,
              useAt: [],
              kind: 'operation_result',
            },
          );
          await dispatchEvent(session, {
            type: 'protocol',
            operation: { ref: operation.ref },
            status: 'failed',
            errorCode: String(data.error),
          });
          return;
        }
        if (
          !response.ok ||
          typeof data.access_token !== 'string' ||
          !data.access_token
        ) {
          operation.status = 'failed';
          await dispatchEvent(session, {
            type: 'protocol',
            operation: { ref: operation.ref },
            status: 'failed',
            errorCode: 'INVALID_TOKEN_RESPONSE',
          });
          return;
        }
        const identity = await oidcIdentity(
          session.connection,
          operation.profile,
          data,
          undefined,
          session,
        );
        if (!active()) return;
        if (Date.now() >= operation.expiresAt) {
          expire();
          return;
        }
        const bundleData = {
          ...data,
          profile_id: operation.profile.id,
          profile_hash: createHash('sha256')
            .update(canonical(asJson(operation.profile)))
            .digest('hex'),
          ...(typeof data.expires_in === 'number'
            ? {
                expires_at: new Date(
                  Date.now() + data.expires_in * 1000,
                ).toISOString(),
              }
            : {}),
        };
        const bundle = putRef(session, asJson(bundleData), {
          secret: true,
          useAt: operation.profile.resourceOrigins,
          kind: 'oauth_bundle',
          ...(identity ? { account: identity } : {}),
          protocolPrivate: true,
        });
        const evidence = putRef(
          session,
          { kind: 'oauth2', profile: operation.profile.id },
          {
            secret: false,
            useAt: [],
            kind: 'evidence',
            sources: getRef(session, bundle).sources,
            ...(identity ? { account: identity } : {}),
          },
        );
        operation.status = 'completed';
        operation.result = bundle.ref;
        operation.evidence = evidence.ref;
        await dispatchEvent(session, {
          type: 'protocol',
          operation: { ref: operation.ref },
          status: 'completed',
          result: bundle,
        });
      } catch (error) {
        if (error instanceof CollectionError && error.code==='AUTH_OAUTH_SECRET_MISSING') {
          if (!active()) return;
          operation.status='failed';
          operation.errorCode=error.code;
          await dispatchEvent(session,{type:'protocol',operation:{ref:operation.ref},status:'failed',errorCode:error.code});
          return;
        }
        operation.intervalMs = (operation.intervalMs ?? 5000) * 2;
        arm();
      }
    };
    arm();
  }

  async function exchangeCode(
    session: LoginSession,
    operation: OperationRecord,
    code: string,
  ) {
    const profile = operation.profile;
    const response = await requestToken(session.connection,profile,{
      grant_type:'authorization_code',
      [operation.exchange?.codeField ?? 'code']:code,
      redirect_uri:operation.redirectUri!,
      code_verifier:operation.verifier!,
    },operation.exchange?.encoding ?? 'form',session);
    const data = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (!response.ok || typeof data.access_token !== 'string')
      throw new CollectionError(
        'AUTH_OAUTH_EXCHANGE_FAILED',
        String((data as { error?: unknown }).error ?? response.status),
      );
    const identity = await oidcIdentity(
      session.connection,
      profile,
      data,
      operation.nonce,
      session,
    );
    const bundleData = {
      ...data,
      profile_id: profile.id,
      profile_hash: createHash('sha256')
        .update(canonical(asJson(profile)))
        .digest('hex'),
      ...(typeof data.expires_in === 'number'
        ? {
            expires_at: new Date(
              Date.now() + data.expires_in * 1000,
            ).toISOString(),
          }
        : {}),
    };
    const bundle = putRef(session, asJson(bundleData), {
      secret: true,
      useAt: profile.resourceOrigins,
      kind: 'oauth_bundle',
      ...(identity ? { account: identity } : {}),
      protocolPrivate: true,
    });
    const evidence = putRef(
      session,
      { kind: 'oauth2', profile: profile.id, issuer: profile.issuer ?? null },
      {
        secret: false,
        useAt: [],
        kind: 'evidence',
        sources: getRef(session, bundle).sources,
        ...(identity ? { account: identity } : {}),
      },
    );
    operation.status = 'completed';
    operation.result = bundle.ref;
    operation.evidence = evidence.ref;
    await dispatchEvent(session, {
      type: 'protocol',
      operation: { ref: operation.ref },
      status: 'completed',
      result: bundle,
    });
  }

  async function group(key: string): Promise<AuthConnectionView | undefined> {
    const connection = await loadConnection(key);
    if (!connection) return undefined;
    return connectionView(connection);
  }
  async function connectionView(
    connection: AuthConnectionRecord,
  ): Promise<AuthConnectionView> {
    const key = connection.id;
    const driver = await options.store.getDriver(connection.driverKey);
    const members = await options.store.members(key);
    const saved = await options.store.getCredentials(key);
    const appSecrets = new Set(
      await options.store.applicationSecrets(connection.driverKey),
    );
    const applicable = connection.lastCompletedMethod
      ? driver?.definition.methods.find(
          (method) => method.id === connection.lastCompletedMethod,
        )
      : undefined;
    const requiredOutputs =
      (applicable
        ? driver?.definition.outputs.filter(
            (output) =>
              applicable.outputs.includes(output.name) && output.required,
          )
        : driver?.definition.outputs.filter((output) => output.required)) ?? [];
    const configured =
      requiredOutputs.length > 0 &&
      requiredOutputs.every((output) => {
        const name = connection.credentialTargets.find(
          (target) => target.output === output.name,
        )?.secretName;
        return name !== undefined && saved[name] !== undefined;
      });
    const targetNames = new Set(Object.keys(saved));
    const lastCheckedAt = connection.lastCheckedAt;
    const lastError = connection.lastError;
    const hostAvailable = new Set(CAPABILITIES);
    if (!options.browserRuntime) {
      hostAvailable.delete('browser.open');
      hostAvailable.delete('browser.command');
      hostAvailable.delete('browser.evaluate');
    }
    const methods = driver
      ? await Promise.all(
          driver.definition.methods.map(async (method) => {
            const needed = [
              ...new Set([
                ...driver.definition.requiredCapabilities,
                ...method.requiredCapabilities,
              ]),
            ];
            const missing = needed.filter((item) => !hostAvailable.has(item));
            const targetMissing = method.outputs.some(
              (output) =>
                !connection.credentialTargets.some(
                  (target) => target.output === output,
                ),
            );
            const oauthMissing =
              (needed.includes('oauth2.authorization_code') &&
                !connection.oauthProfiles.some(
                  (profile) => profile.authorizationEndpoint,
                )) ||
              (needed.includes('oauth2.device_code') &&
                !connection.oauthProfiles.some(
                  (profile) => profile.deviceAuthorizationEndpoint,
                ));
            const appSecretMissing =
              needed.some((c) => c.startsWith('oauth2.')) &&
              connection.oauthProfiles.some(
                (profile) =>
                  profile.clientAuthentication !== 'none' &&
                  (!profile.clientSecretName ||
                    !appSecrets.has(profile.clientSecretName)),
              );
            const targetNames = method.outputs
              .map(
                (output) =>
                  connection.credentialTargets.find(
                    (target) => target.output === output,
                  )?.secretName,
              )
              .filter((name): name is string => Boolean(name));
            const configured = method.outputs
              .filter(
                (name) =>
                  driver.definition.outputs.find(
                    (output) => output.name === name,
                  )?.required,
              )
              .every((output) => {
                const name = connection.credentialTargets.find(
                  (target) => target.output === output,
                )?.secretName;
                return !!name && saved[name] !== undefined;
              });
            const value = targetNames
              .map((name) => saved[name]?.value)
              .find((value) => value !== undefined);
            const preview = configured && value ? maskSecret(value) : undefined;
            return {
              id: method.id,
              label: method.label,
              ...(method.description
                ? { description: method.description }
                : {}),
              configured,
              ...(preview ? { preview } : {}),
              verification: method.verification,
              available:
                missing.length === 0 &&
                !oauthMissing &&
                !targetMissing &&
                !appSecretMissing,
              ...(missing.length ||
              oauthMissing ||
              targetMissing ||
              appSecretMissing
                ? {
                    unavailableReason: appSecretMissing
                      ? '请先配置应用密钥'
                      : targetMissing
                        ? 'One or more method outputs have no credential target'
                        : oauthMissing
                          ? 'OAuth profile is not configured'
                          : `Missing capabilities: ${missing.join(', ')}`,
                  }
                : {}),
              requiredCapabilities: needed,
            };
          }),
        )
      : [];
    const defaultMethod =
      connection.defaultMethod &&
      methods.some(
        (method) => method.id === connection.defaultMethod && method.available,
      )
        ? connection.defaultMethod
        : null;
    const error = !driver
      ? { code: 'AUTH_NOT_FOUND', message: '认证驱动不存在' }
      : methods.every((method) => !method.available)
        ? { code: 'AUTH_SDK_UNSUPPORTED', message: '当前驱动没有可用登录方法' }
        : undefined;
    const displayedCookies = new Set<string>();
    const credentials = connection.credentialTargets.flatMap((target) => {
      const value = saved[target.secretName];
      if (!value) return [];
      const cookie = cookieIdentity(value.value, target.format);
      if (cookie) {
        const key = JSON.stringify([
          cookie,
          [...target.useAt].sort(),
          value.expiresAt,
        ]);
        if (displayedCookies.has(key)) return [];
        displayedCookies.add(key);
      }
      const output = driver?.definition.outputs.find(
        (item) => item.name === target.output,
      );
      return [
        {
          name: target.secretName,
          label: cookie ? 'Cookie' : output?.label || target.output,
          kind: cookie ? ('cookies' as const) : output?.kind || value.kind,
          preview: credentialPreview(value.value, target.format),
          expiresAt: value.expiresAt,
        },
      ];
    });
    return {
      ...connection,
      identity: connection.accountKey ? 'identified' : 'unknown',
      id: connection.id,
      label: connection.label,
      driverKey: connection.driverKey,
      driverHash: driver?.codeHash ?? '',
      credentials,
      methods,
      defaultMethod,
      ...(error ? { error } : {}),
      sourceIds: members.map((member) => member.id),
      sourceNames: members.map((member) => member.name),
      secretNames: [...targetNames].sort(),
      configured,
      lastCompletedMethod: connection.lastCompletedMethod,
      verification: !configured
        ? 'not_configured'
        : lastError
          ? credentialStatus(lastError)
          : connection.verifiedAt
            ? 'verified'
            : 'unverified',
      lastCheckedAt,
      lastError,
    };
  }

  async function background(
    key: string,
    mode: 'verify' | 'refresh',
    method: string | undefined,
    data: AuthJson,
  ): Promise<LoginSessionView> {
    const release = beginPreparation();
    try {
      const lock = options.locks.acquire(`auth:${key}`, mode);
      try {
        const connection = await loadConnection(key);
        if (!connection) throw new CollectionError('AUTH_NOT_FOUND');
        const driver = await options.store.getDriver(connection.driverKey);
        if (!driver) throw new CollectionError('AUTH_NOT_FOUND');
        if (byConnection.has(key))
          throw new CollectionError('AUTH_BUSY', '认证组有活动登录');
        const selected =
          method ?? connection.lastCompletedMethod ?? connection.defaultMethod;
        if (!selected) throw new CollectionError('AUTH_METHOD_NOT_FOUND');
        if (!driver.definition.methods.some((item) => item.id === selected))
          throw new CollectionError('AUTH_METHOD_NOT_FOUND');
        const compiled = await compileDriver({
          definition: driver.definition,
          code: driver.code,
          computations: driver.computations,
        });
        const session: LoginSession = {
          id: randomUUID(),
          lifetime: new AbortController(),
          protocolRequests: new Set(),
          connection,
          driver,
          prepared: compiled.prepared,
          computations: compiled.computations,
          method: selected,
          mode,
          state: null,
          refs: new Map(),
          sealedBytes: 0,
          hostCalls: 0,
          resourceLimitHit: false,
          interaction: null,
          status: 'validating',
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          deadline: Date.now() + 60_000,
          submissions: new Map(),
          cooldowns: new Map(),
          acceptedActions: 0,
          sensitiveInputs: 0,
          eventCount: 0,
          computeCalls: 0,
          computeMs: 0,
          secretKey: randomBytes(32),
          cookieJar: createCookieJar(),
          browserRefs: new Set(),
          callbacks: new Map(),
          operations: new Map(),
          lockKey: `auth:${key}`,
          lockToken: lock,
          dispatch: Promise.resolve(),
        };
        const credentials: Record<string, AuthRef> = {};
        for (const output of driver.definition.outputs) {
          const target = connection.credentialTargets.find(
            (item) => item.output === output.name,
          );
          if (!target) continue;
          const value = (
            await options.store.getCredentialBundle(key, target.secretName)
          )?.value;
          if (value === undefined) continue;
          let stored: AuthJson = value;
          if (
            output.kind === 'oauth2' ||
            target.format === 'browser_cookies_json'
          ) {
            try {
              stored = JSON.parse(value) as AuthJson;
            } catch {
              stored = value;
            }
          }
          credentials[output.name] = putRef(session, stored, {
            secret: true,
            useAt: target.useAt,
            kind: output.kind === 'oauth2' ? 'oauth_bundle' : 'stored',
            protocolPrivate: output.kind === 'oauth2',
            sources: candidateSources(session, stored, target.format),
          });
        }
        session.storedSources = sourcesOf(session, credentials);
        assertAvailable();
        sessions.set(session.id, session);
        byConnection.set(key, session.id);
        session.deadlineTimer = setTimeout(
          () => cancelSession(session, 'expired'),
          Math.max(0, session.deadline - Date.now()),
        );
        session.deadlineTimer.unref?.();
        if (mode === 'verify') {
          await dispatchEvent(session, { type: 'verify', credentials });
        } else {
          await dispatchEvent(session, { type: 'refresh', credentials, data });
        }
        if (session.status === 'waiting_user') {
          failSession(
            session,
            'AUTH_INTERACTION_UNSUPPORTED',
            '后台验证/刷新不能展示交互',
          );
        }
        // A verification/refresh that rejects the credential must be visible on
        // the provider/source status; other driver failures (e.g. a method that
        // does not implement verify) leave the saved state untouched.
        if (session.status === 'failed' && session.error) {
          const code = authFailureCode(session.error.code);
          if (code) await options.store.markFailure(key, code);
        }
        return view(session);
      } finally {
        lock.release();
      }
    } finally {
      release();
    }
  }

  async function startNewConnection(
    input: unknown,
    { method, clientId }: LoginStartOptions,
    receipt: StartReceipt,
  ): Promise<LoginSessionView> {
    reserveLogin(receipt);
    const release = beginPreparation();
    try {
      const prepared = await prepareConnection(input);
      assertLoginAvailable(receipt);
      if (input && typeof input === 'object' && Object.hasOwn(input, 'id'))
        throw new CollectionError('AUTH_CONNECTION_INVALID');
      drafts.set(prepared.id, prepared);
      try {
        return await startConnection(prepared.id, { method, clientId }, receipt);
      } catch (error) {
        drafts.delete(prepared.id);
        throw error;
      }
    } finally {
      release();
    }
  }
  async function startConnection(
    key: string,
    { method, clientId }: LoginStartOptions,
    receipt: StartReceipt,
  ): Promise<LoginSessionView> {
    const release = beginPreparation();
    try {
      assertLoginAvailable(receipt);
      const activeId = byConnection.get(key);
      const active = activeId ? sessions.get(activeId) : undefined;
      if (active && ['waiting_user', 'validating'].includes(active.status)) {
        receipt.sessionId = active.id;
        return view(active);
      }
      if (active) await cleanup(active, true);
      const pending = loginStarts.get(key);
      if (pending) {
        const result = await pending;
        receipt.sessionId = result.sessionId;
        return result;
      }
      reserveLogin(receipt);
      const starting = (async () => {
        const lock = options.locks.acquire(`auth:${key}`, 'login');
        let initialized = false;
        try {
          const connection = await loadConnection(key);
          if (!connection) throw new CollectionError('AUTH_NOT_FOUND');
          const driver = await options.store.getDriver(connection.driverKey);
          if (!driver) throw new CollectionError('AUTH_NOT_FOUND');
          const viewGroup = (await group(key))!;
          const selected = method ?? viewGroup.defaultMethod;
          if (!selected) throw new CollectionError('AUTH_METHOD_NOT_FOUND');
          const methodView = viewGroup.methods.find(
            (item) => item.id === selected,
          );
          if (!methodView) throw new CollectionError('AUTH_METHOD_NOT_FOUND');
          if (!methodView.available)
            throw new CollectionError(
              'AUTH_SDK_UNSUPPORTED',
              methodView.unavailableReason,
            );
          const active = byConnection.get(key);
          if (active)
            throw new CollectionError(
              'AUTH_BUSY',
              `登录连接已有活动会话：${active}`,
            );
          if (
            [...sessions.values()].filter((session) =>
              ['waiting_user', 'validating'].includes(session.status),
            ).length >= MAX_SESSIONS
          )
            throw new CollectionError('AUTH_LIMIT', '同时登录会话过多');
          const compiled = await compileDriver({
            definition: driver.definition,
            code: driver.code,
            computations: driver.computations,
          });
          const draft = drafts.has(key);
          assertLoginAvailable(receipt);
          if (draft)
            await options.store.initializeSiteTemplate(driver, connection);
          assertLoginAvailable(receipt);
          const session: LoginSession = {
            id: randomUUID(),
            lifetime: new AbortController(),
            protocolRequests: new Set(),
            connection,
            draft,
            driver,
            prepared: compiled.prepared,
            computations: compiled.computations,
            method: selected,
            mode: 'login',
            state: null,
            refs: new Map(),
            sealedBytes: 0,
            hostCalls: 0,
            resourceLimitHit: false,
            interaction: null,
            status: 'validating',
            createdAt: Date.now(),
            expiresAt:
              Date.now() +
              Math.min(1800, connection.policy.maxSessionSeconds ?? 600) * 1000,
            deadline:
              Date.now() +
              Math.min(1800, connection.policy.maxSessionSeconds ?? 600) * 1000,
            submissions: new Map(),
            cooldowns: new Map(),
            acceptedActions: 0,
            sensitiveInputs: 0,
            eventCount: 0,
            computeCalls: 0,
            computeMs: 0,
            secretKey: randomBytes(32),
            cookieJar: createCookieJar(),
            browserRefs: new Set(),
            callbacks: new Map(),
            operations: new Map(),
            lockKey: `auth:${key}`,
            lockToken: lock,
            clientId,
            dispatch: Promise.resolve(),
          } as LoginSession;
          sessions.set(session.id, session);
          receipt.sessionId = session.id;
          preparingLogins.delete(receipt);
          byConnection.set(key, session.id);
          initialized = true;
          session.deadlineTimer = setTimeout(
            () => cancelSession(session, 'expired'),
            Math.max(0, session.deadline - Date.now()),
          );
          session.deadlineTimer.unref?.();
          await dispatchEvent(session, { type: 'begin', method: selected });
          return view(session);
        } catch (error) {
          if (!initialized) lock.release();
          throw error;
        }
      })();
      loginStarts.set(key, starting);
      try {
        return await starting;
      } finally {
        if (loginStarts.get(key) === starting) loginStarts.delete(key);
      }
    } finally {
      release();
    }
  }
  // Deactivation invalidates outstanding redirects and temporary login
  // material. Stored accounts and their verified credentials stay in PG.
  async function drain() {
    stopping.abort();
    for (const session of sessions.values())
      cancelSession(session, 'cancelled');
    await Promise.allSettled([...preparations]);
    await Promise.allSettled([...protocolRequests, ...refreshes.values()]);
    for (const session of sessions.values()) {
      cancelSession(session, 'cancelled');
      await session.dispatch;
      await cleanup(session, true);
      if (session.retentionTimer) clearTimeout(session.retentionTimer);
      session.retentionTimer = undefined;
    }
    sessions.clear();
    startReceipts.clear();
    startDigestKey.fill(0);
    preparingLogins.clear();
    byConnection.clear();
    drafts.clear();
    identityCommits.clear();
    if (closed) refreshFailures.clear();
    oauthStates.clear();
    customStates.clear();
  }
  const service: AuthService = {
    async drivers() {
      return (await options.store.listDrivers()).map(
        ({ key, name, description, updatedAt }) => ({
          key,
          name,
          description,
          updatedAt,
        }),
      );
    },
    driver: (key) => options.store.getDriver(key),
    async saveDriver(input,expectedUpdatedAt) {
      const validated = validateDriverInput(input);
      const compiled = await compileDriver(validated);
      return options.store.saveDriver({
        ...validated,
        codeHash: compiled.codeHash,
      },expectedUpdatedAt);
    },
    async deleteDriver(key,expectedUpdatedAt) {
      if (!(await options.store.deleteDriver(key,expectedUpdatedAt)))
        throw new CollectionError('AUTH_NOT_FOUND');
    },
    async saveConnection(input) {
      const prepared = await prepareConnection(input);
      const lock = options.locks.acquire(
        `auth:${prepared.id}`,
        'connection update',
      );
      try {
        return await options.store.saveConnection(prepared);
      } finally {
        lock.release();
      }
    },
    async renameConnection(id, label) {
      const name = z.string().trim().min(1).max(200).parse(label);
      const lock = options.locks.acquire(`auth:${id}`, 'account rename');
      try {
        if (!(await options.store.renameConnection(id, name)))
          throw new CollectionError('AUTH_NOT_FOUND');
        return (await group(id))!;
      } finally {
        lock.release();
      }
    },
    async sites() {
      const accounts = await service.connections();
      const result: AuthSiteView[] = [];
      for (const driver of await options.store.listDrivers()) {
        const members = accounts.filter(
          (item) => item.driverKey === driver.key,
        );
        const config =
          (await options.store.siteTemplate(driver.key)) ?? members[0];
        const template = config
          ? await connectionView(
              await prepareConnection({
                ...connectionConfig(config),
                driverKey: driver.key,
                label: driver.name,
              }),
            )
          : undefined;
        result.push({
          key: driver.key,
          name: driver.name,
          accounts: members,
          methods: template?.methods ?? [],
          defaultMethod: template?.defaultMethod ?? null,
          unboundSourceCount: await options.store.unboundSourceCount(
            driver.key,
          ),
          canLogin: template?.methods.some((item) => item.available) ?? false,
          canSetup: !!driver.definition.setup,
        });
      }
      return result;
    },
    async siteSetup(driverKey) {
      const driver = await options.store.getDriver(driverKey);
      if (!driver) throw new CollectionError('AUTH_NOT_FOUND');
      const setup = driver.definition.setup;
      if (!setup) throw new CollectionError('AUTH_SETUP_UNAVAILABLE');
      const saved = await options.store.siteTemplate(driverKey);
      const names = new Set(await options.store.applicationSecrets(driverKey));
      const applications: NonNullable<AuthSiteSetupView['applications']> = [];
      const seen = new Set<string>();
      for (const config of [
        saved,
        ...(await options.store.listConnections()).filter(
          (c) => c.driverKey === driverKey,
        ),
      ]) {
        if (!config || !config.oauthProfiles.length) continue;
        const signature = canonical(asJson(config.oauthProfiles));
        if (seen.has(signature)) continue;
        seen.add(signature);
        applications.push({
          ...('id' in config ? { connectionId: String(config.id) } : {}),
          label: 'label' in config ? String(config.label) : driver.name,
          profiles: config.oauthProfiles.map((p) => ({
            id: p.id,
            clientId: p.clientId,
          })),
        });
      }
      return {
        applications,
        driverHash: driver.codeHash,
        ...(setup.instructions ? { instructions: setup.instructions } : {}),
        ...(setup.helpUrl ? { helpUrl: setup.helpUrl } : {}),
        profiles: setup.oauthProfiles.map((profile) => {
          const previous = saved?.oauthProfiles.find(
            (p) => p.id === profile.id,
          );
          const clientId = previous?.clientId ?? '';
          const name = applicationSecretName(profile, clientId, previous);
          return {
            id: profile.id,
            clientId,
            needsSecret: profile.clientAuthentication !== 'none',
            secretConfigured: !!clientId && names.has(name),
          };
        }),
      };
    },
    async saveSiteSetup(driverKey, input) {
      const parsed = authSiteSetupInputSchema.safeParse(input);
      if (!parsed.success) throw new CollectionError('AUTH_SETUP_INVALID');
      const lock = options.locks.acquire(
        `auth-site:${driverKey}`,
        'application setup',
      );
      try {
        const driver = await options.store.getDriver(driverKey);
        if (!driver) throw new CollectionError('AUTH_NOT_FOUND');
        if (driver.codeHash !== parsed.data.driverHash)
          throw new CollectionError('AUTH_CONFIGURATION_CHANGED');
        const setup = driver.definition.setup;
        if (!setup) throw new CollectionError('AUTH_SETUP_UNAVAILABLE');
        const inputs = parsed.data.profiles;
        if (
          inputs.length !== setup.oauthProfiles.length ||
          new Set(inputs.map((p) => p.id)).size !== inputs.length ||
          inputs.some(
            (p) => !setup.oauthProfiles.some((base) => base.id === p.id),
          )
        )
          throw new CollectionError('AUTH_SETUP_INVALID');
        const saved = await options.store.siteTemplate(driverKey);
        const existingSecrets = new Set(
          await options.store.applicationSecrets(driverKey),
        );
        const secrets: Record<string, string> = {};
        const oauthProfiles = setup.oauthProfiles.map((profile) => {
          const value = inputs.find((p) => p.id === profile.id)!;
          const name = applicationSecretName(
            profile,
            value.clientId,
            saved?.oauthProfiles.find((p) => p.id === profile.id),
          );
          if (
            profile.clientAuthentication === 'none' &&
            value.clientSecret !== undefined
          )
            throw new CollectionError('AUTH_SETUP_INVALID');
          if (value.clientSecret !== undefined) {
            if (isMaskedSecret(value.clientSecret))
              throw new CollectionError('AUTH_CREDENTIAL_MASKED');
            secrets[name] = value.clientSecret;
          }
          if (
            profile.clientAuthentication !== 'none' &&
            !secrets[name] &&
            !existingSecrets.has(name)
          )
            throw new CollectionError('AUTH_APP_SECRET_REQUIRED');
          return {
            ...profile,
            clientId: value.clientId,
            ...(profile.clientAuthentication === 'none'
              ? {}
              : { clientSecretName: name }),
          };
        });
        const {
          instructions: _instructions,
          helpUrl: _helpUrl,
          ...base
        } = setup;
        const prepared = await prepareConnection({
          ...base,
          driverKey,
          label: driver.name,
          oauthProfiles,
          defaultMethod: driver.definition.defaultMethod,
        });
        await options.store.saveSiteSetup(
          driverKey,
          driver.codeHash,
          connectionConfig(prepared),
          secrets,
        );
        return service.siteSetup(driverKey);
      } finally {
        lock.release();
      }
    },
    async siteLogin(driverKey, request = {}) {
      const { method, label, clientId, templateConnectionId } = request;
      return loginRequest(
        { kind: 'site', driverKey, method, label, templateConnectionId },
        request,
        async (receipt) => {
          reserveLogin(receipt);
          const release = beginPreparation();
          try {
            const driver = await options.store.getDriver(driverKey);
            if (!driver) throw new CollectionError('AUTH_NOT_FOUND');
            const selected =
              templateConnectionId === undefined
                ? undefined
                : await options.store.getConnection(
                    z
                      .string()
                      .regex(/^[a-z0-9][a-z0-9_-]{0,127}$/)
                      .parse(templateConnectionId),
                  );
            if (
              templateConnectionId !== undefined &&
              (!selected || selected.driverKey !== driverKey)
            )
              throw new CollectionError('AUTH_DRIVER_MISMATCH');
            const config =
              selected ??
              (await options.store.siteTemplate(driverKey)) ??
              (await options.store.listConnections()).find(
                (item) => item.driverKey === driverKey,
              );
            if (!config)
              throw new CollectionError(
                'AUTH_CONNECTION_INVALID',
                '请先配置此网站的登录方式',
              );
            return startNewConnection(
              {
                ...connectionConfig(config),
                driverKey,
                label:
                  label === undefined
                    ? driver.name
                    : z.string().trim().min(1).max(200).parse(label),
              },
              { method, clientId },
              receipt,
            );
          } finally {
            release();
          }
        },
      );
    },
    async deleteConnection(id) {
      const lock = options.locks.acquire(`auth:${id}`, 'connection delete');
      try {
        if (!(await options.store.getConnection(id)))
          throw new CollectionError('AUTH_NOT_FOUND');
        await options.store.deleteConnection(id);
      } finally {
        lock.release();
      }
    },
    async startNew(input, request = {}) {
      return loginRequest(
        { kind: 'new', input, method: request.method },
        request,
        (receipt) => startNewConnection(input, request, receipt),
      );
    },
    applicationSecrets: (key) => options.store.applicationSecrets(key),
    async setApplicationSecret(key, name, value) {
      if (!(await options.store.getDriver(key)))
        throw new CollectionError('AUTH_NOT_FOUND');
      if (
        !/^[a-z0-9][a-z0-9_.-]{0,127}$/.test(name) ||
        !value ||
        value.length > 64 * 1024
      )
        throw new CollectionError('INVALID_SECRET');
      await options.store.setApplicationSecret(key, name, value);
      return options.store.applicationSecrets(key);
    },
    async deleteApplicationSecret(key, name) {
      await options.store.deleteApplicationSecret(key, name);
      return options.store.applicationSecrets(key);
    },
    async connections() {
      const bindings = await options.store.listConnections();
      const result: AuthConnectionView[] = [];
      for (const item of bindings) {
        const current = await group(item.id);
        if (current) result.push(current);
      }
      return result;
    },
    connection: group,
    async credentialsSet(key, values, confirmIdentityReset = false) {
      const lock = options.locks.acquire(`auth:${key}`, 'credential import');
      try {
        const connection = await loadConnection(key);
        if (!connection) throw new CollectionError('AUTH_NOT_FOUND');
        const driver = await options.store.getDriver(connection.driverKey);
        if (!driver) throw new CollectionError('AUTH_NOT_FOUND');
        const targets = new Map(
          connection.credentialTargets.map((target) => [
            target.secretName,
            target,
          ]),
        );
        for (const name of Object.keys(values))
          if (!targets.has(name)) throw new CollectionError('INVALID_SECRET');
        const normalized: Record<string, string> = {};
        for (const [name, value] of Object.entries(values)) {
          const target = targets.get(name)!;
          if (target.format !== 'browser_cookies_json') {
            normalized[name] = value;
            continue;
          }
          try {
            normalized[name] = cookieJsonValue(
              browserCookies(
                connection.policy.cookieDomains,
                target.useAt,
                value,
              ),
            );
          } catch (error) {
            if (error instanceof CapabilityError)
              throw new CollectionError('AUTH_CREDENTIAL_INVALID');
            throw error;
          }
        }
        if (
          !Object.keys(normalized).length ||
          Object.values(normalized).some((value) => isMaskedSecret(value))
        )
          throw new CollectionError('AUTH_CREDENTIAL_INVALID');
        const committedValues = Object.entries(normalized).map(
          ([name, value]) => {
            const target = targets.get(name)!;
            return {
              output: target.output,
              secretName: name,
              format: target.format,
              value,
              useAt: target.useAt,
            };
          },
        );
        const method = driver.definition.methods.find((method) =>
          method.outputs.every((output) =>
            committedValues.some((value) => value.output === output),
          ),
        )?.id;
        if (!method) throw new CollectionError('AUTH_CREDENTIAL_MISSING');
        await options.store.commitCredentials({
          connection,
          driver,
          method,
          values: committedValues,
          verification: 'unverified',
          allowIdentityReset: confirmIdentityReset,
        });
      } finally {
        lock.release();
      }
      return (await group(key))!;
    },
    async credentialsClear(key) {
      const lock = options.locks.acquire(`auth:${key}`, 'credential clear');
      try {
        const connection = await loadConnection(key);
        if (!connection) throw new CollectionError('AUTH_NOT_FOUND');
        await options.store.clearCredentials(connection);
      } finally {
        lock.release();
      }
      return (await group(key))!;
    },
    async start(key, request = {}) {
      return loginRequest(
        { kind: 'connection', key, method: request.method },
        request,
        (receipt) => startConnection(key, request, receipt),
      );
    },
    async verify(key, method) {
      return background(key, 'verify', method, {});
    },
    async refresh(key, method, data) {
      return background(key, 'refresh', method, data ?? {});
    },
    getSession(id) {
      const session = sessions.get(id);
      return session ? view(session) : undefined;
    },
    async submit(id, input) {
      const session = sessions.get(id);
      if (!session) throw new CollectionError('LOGIN_SESSION_UNAVAILABLE');
      if (
        ['succeeded', 'failed', 'expired', 'cancelled'].includes(session.status)
      )
        return view(session);
      if (
        !input ||
        typeof input.interactionId !== 'string' ||
        typeof input.actionId !== 'string' ||
        typeof input.submissionId !== 'string' ||
        !/^[0-9a-f-]{36}$/i.test(input.submissionId) ||
        !input.values ||
        typeof input.values !== 'object' ||
        Buffer.byteLength(canonical(input.values as AuthJson), 'utf8') >
          256 * 1024
      )
        throw new CollectionError('INVALID_ARGUMENT');
      const digest = createHmac('sha256', session.secretKey)
        .update(canonical(input as unknown as AuthJson))
        .digest('hex');
      const previous = session.submissions.get(input.submissionId);
      if (previous !== undefined) {
        if (previous !== digest) throw new CollectionError('INPUT_CONFLICT');
        return view(session);
      }
      const interaction = session.interaction;
      if (
        !interaction ||
        interaction.id !== input.interactionId ||
        interaction.consumed ||
        Date.now() > new Date(interaction.expiresAt).valueOf() ||
        Date.now() > session.expiresAt
      )
        throw new CollectionError('INTERACTION_STALE');
      const action = interaction.actions.find(
        (item) => item.id === input.actionId,
      );
      if (!action) throw new CollectionError('INTERACTION_STALE');
      if (session.acceptedActions >= 30)
        throw new CollectionError('AUTH_INPUT_LIMIT');
      const cooldownUntil = session.cooldowns.get(action.id) ?? 0;
      if (Date.now() < cooldownUntil)
        throw new CollectionError('AUTH_COOLDOWN', '该动作仍在冷却中');
      const values: Record<string, string | boolean | AuthRef> = {};
      for (const name of action.submitFields) {
        const field = interaction.fieldMap.get(name)!;
        const raw = input.values[name];
        if (field.required && (raw === undefined || raw === ''))
          throw new CollectionError('INVALID_ARGUMENT');
        if (raw === undefined) continue;
        if (field.control === 'checkbox') {
          if (typeof raw !== 'boolean')
            throw new CollectionError('INVALID_ARGUMENT');
          values[name] = raw;
          continue;
        }
        if (typeof raw !== 'string')
          throw new CollectionError('INVALID_ARGUMENT');
        if (raw.length > (field.maxLength ?? 64 * 1024))
          throw new CollectionError('INVALID_ARGUMENT');
        if (field.minLength && raw.length < field.minLength)
          throw new CollectionError('INVALID_ARGUMENT');
        if (field.sensitive) {
          session.sensitiveInputs++;
          if (session.sensitiveInputs > 10)
            throw new CollectionError('AUTH_INPUT_LIMIT');
          values[name] = putRef(session, raw, {
            secret: true,
            useAt: [
              ...new Set([
                ...session.connection.policy.network.map((item) => item.origin),
                ...session.connection.credentialTargets.flatMap(
                  (item) => item.useAt,
                ),
              ]),
            ],
            kind: 'input',
          });
        } else values[name] = raw;
      }
      interaction.consumed = true;
      if (action.cooldownMs)
        session.cooldowns.set(action.id, Date.now() + action.cooldownMs);
      session.submissions.set(input.submissionId, digest);
      session.acceptedActions++;
      session.status = 'validating';
      const event: AuthEvent = {
        type: 'input',
        interactionId: interaction.id,
        actionId: action.id,
        values,
      };
      await dispatchEvent(session, event);
      return view(session);
    },
    async cancel(id) {
      const session = sessions.get(id);
      if (!session) throw new CollectionError('LOGIN_SESSION_UNAVAILABLE');
      if (session.status !== 'succeeded') cancelSession(session, 'cancelled');
      await session.dispatch;
      await cleanup(session, true);
      return view(session);
    },
    async handleOAuthCallback(connectionId, profileId, params) {
      const release = beginPreparation();
      try {
        const state = params.get('state') ?? '';
        const entry = oauthStates.get(state);
        if (
          !entry ||
          entry.connectionId !== connectionId ||
          entry.profileId !== profileId
        )
          return { status: 'rejected' };
        const session = sessions.get(entry.sessionId);
        if (!session || Date.now() > session.expiresAt) {
          oauthStates.delete(state);
          return { status: 'expired' };
        }
        const operation = session.operations.get(entry.operation);
        if (!operation) return { status: 'rejected' };
        const error = params.get('error');
        const issuer = params.get('iss');
        if (
          !error &&
          operation.profile.issuer &&
          issuer !== operation.profile.issuer
        ) {
          operation.status = 'failed';
          operation.errorCode = 'AUTH_OAUTH_ISSUER_MISMATCH';
          await dispatchEvent(session, {
            type: 'protocol',
            operation: { ref: operation.ref },
            status: 'failed',
            errorCode: operation.errorCode,
          });
          return { status: 'rejected' };
        }
        if (error) {
          operation.status = 'denied';
          operation.errorCode = error;
          await dispatchEvent(session, {
            type: 'protocol',
            operation: { ref: operation.ref },
            status: 'denied',
            errorCode: error,
          });
          return { status: 'denied' };
        }
        const code = params.get('code');
        if (!code) return { status: 'rejected' };
        oauthStates.delete(state);
        try {
          await exchangeCode(session, operation, code);
          return { status: 'completed' };
        } catch (errorValue) {
          operation.status = 'failed';
          operation.errorCode =
            errorValue instanceof CollectionError
              ? errorValue.code
              : 'AUTH_OAUTH_EXCHANGE_FAILED';
          await dispatchEvent(session, {
            type: 'protocol',
            operation: { ref: operation.ref },
            status: 'failed',
            errorCode: operation.errorCode,
          });
          return { status: 'failed' };
        }
      } finally {
        release();
      }
    },
    async handleCustomCallback(connectionId, channel, params) {
      const state = params.get('state') ?? '';
      const value = customStates.get(state);
      if (
        !value ||
        value.connectionId !== connectionId ||
        value.channel !== channel
      )
        return { status: 'rejected' };
      if (Date.now() > value.expiresAt) {
        customStates.delete(state);
        return { status: 'expired' };
      }
      const session = sessions.get(value.sessionId);
      if (!session) return { status: 'expired' };
      customStates.delete(state);
      const accepted: Record<string, string> = {};
      for (const key of value.spec.acceptedParameters) {
        const item = params.get(key);
        if (item !== null) accepted[key] = item;
      }
      const ref = putRef(session, accepted, {
        secret: false,
        useAt: [],
        kind: 'callback',
      });
      await dispatchEvent(session, {
        type: 'callback',
        channel,
        response: ref,
      });
      return { status: 'accepted' };
    },
    async resolveCredential(connectionId, name, destination, format) {
      const release = beginPreparation();
      try {
        const connection = await options.store.getConnection(connectionId);
        if (!connection) throw new CollectionError('AUTH_NOT_FOUND');
        const target = connection.credentialTargets.find(
          (target) => target.secretName === name,
        );
        if (!target) return undefined;
        if (destination && !target.useAt.includes(new URL(destination).origin))
          throw new CollectionError('CREDENTIAL_UNAUTHORIZED_ORIGIN');
        let entry = await options.store.getCredentialBundle(
          connection.id,
          name,
        );
        if (!entry) throw new CollectionError('SECRET_NOT_FOUND');
        if (entry.kind !== 'oauth2') {
          let recipe: { refresh?: AuthJson; notBefore?: string } = {};
          if (entry.metadata) {
            try {
              const stored = JSON.parse(entry.metadata);
              const parsed = authRefreshSchema.parse({ data: stored.refresh, notBefore: stored.notBefore });
              recipe = { refresh: parsed.data, notBefore: parsed.notBefore };
            } catch {
              throw new CollectionError('AUTH_REAUTH_REQUIRED', '保存的续期配置无效，请重新登录。');
            }
          }
          if (
            recipe.refresh !== undefined &&
            recipe.notBefore &&
            Date.parse(recipe.notBefore) <= Date.now()
          ) {
            const credentialHash = createHash('sha256')
              .update(entry.value)
              .update(entry.metadata ?? '')
              .digest('hex');
            const failure = refreshFailures.get(connection.id);
            if (
              failure &&
              failure.credentialHash === credentialHash &&
              failure.until > Date.now()
            )
              throw failure.error;
            const driver = await options.store.getDriver(connection.driverKey);
            let refreshing = refreshes.get(connection.id);
            if (!refreshing) {
              if (!driver || entry.driverHash !== driver.codeHash)
                throw new CollectionError(
                  'AUTH_REAUTH_REQUIRED',
                  '登录实现已更新，请重新验证或登录',
                );
              refreshing = (async () => {
                let result = await background(
                  connection.id,
                  'refresh',
                  connection.lastCompletedMethod ?? undefined,
                  recipe.refresh!,
                );
                while (
                  !['succeeded', 'failed', 'expired', 'cancelled'].includes(
                    result.status,
                  )
                ) {
                  await new Promise((resolve) => setTimeout(resolve, 50));
                  const session = sessions.get(result.sessionId);
                  if (!session)
                    throw new CollectionError('AUTH_REFRESH_FAILED');
                  result = view(session);
                }
                if (result.status !== 'succeeded')
                  throw new CollectionError(
                    'error' in result
                      ? (result.error?.code ?? 'AUTH_REFRESH_FAILED')
                      : 'AUTH_REFRESH_FAILED',
                    '会话续期未完成',
                  );
                refreshFailures.delete(connection.id);
                return '';
              })();
              refreshes.set(connection.id, refreshing);
            }
            try {
              await refreshing;
            } catch (error) {
              const failure =
                error instanceof CollectionError
                  ? error
                  : new CollectionError('AUTH_REFRESH_FAILED');
              refreshFailures.set(connection.id, {
                until: Date.now() + 60_000,
                credentialHash,
                error: failure,
              });
              throw failure;
            } finally {
              if (refreshes.get(connection.id) === refreshing)
                refreshes.delete(connection.id);
            }
            entry = await options.store.getCredentialBundle(
              connection.id,
              name,
            );
            if (!entry) throw new CollectionError('SECRET_NOT_FOUND');
          }
          if (
            target.format === 'browser_cookies_json' &&
            format === 'cookie_header'
          ) {
            if (!destination)
              throw new CollectionError('CREDENTIAL_UNAUTHORIZED_ORIGIN');
            let cookies: AuthJson;
            try {
              cookies = JSON.parse(entry.value) as AuthJson;
            } catch {
              throw new CollectionError('AUTH_CREDENTIAL_INVALID');
            }
            return requestCookieHeader(cookies, new URL(destination));
          }
          return entry.value;
        }
        let bundle: Record<string, unknown>;
        try {
          bundle = JSON.parse(entry.value) as Record<string, unknown>;
        } catch {
          return entry.value;
        }
        const driver = await options.store.getDriver(connection.driverKey);
        if (
          !driver ||
          (entry.driverHash && entry.driverHash !== driver.codeHash)
        )
          throw new CollectionError(
            'AUTH_REAUTH_REQUIRED',
            'login driver changed; re-authorize',
          );
        const profile =
          connection.oauthProfiles.find(
            (item) => item.id === String(bundle.profile_id ?? ''),
          ) ?? connection.oauthProfiles[0];
        if (!profile) throw new CollectionError('AUTH_OAUTH_PROFILE_INVALID');
        if (
          typeof bundle.profile_hash === 'string' &&
          bundle.profile_hash !==
            createHash('sha256')
              .update(canonical(asJson(profile)))
              .digest('hex')
        )
          throw new CollectionError(
            'AUTH_REAUTH_REQUIRED',
            'OAuth profile changed; re-authorize',
          );
        const expires =
          entry.expiresAt ??
          (typeof bundle.expires_at === 'string'
            ? new Date(bundle.expires_at).toISOString()
            : undefined);
        if (typeof bundle.access_token !== 'string' || !bundle.access_token)
          throw new CollectionError('AUTH_REAUTH_REQUIRED');
        const currentToken = bundle.access_token;
        if (expires === undefined) return currentToken;
        const deadline = Date.parse(expires);
        if (!Number.isFinite(deadline)) throw new CollectionError('AUTH_REAUTH_REQUIRED');
        // Cap how early a release can consume a rotating credential.
        if (deadline - Date.now() > 900_000) return currentToken;
        const credentialHash = createHash('sha256')
          .update(
            JSON.stringify([entry.value, entry.expiresAt, entry.metadata]),
          )
          .digest('hex');
        const failedCommit = refreshFailures.get(connection.id);
        if (
          failedCommit?.until === Number.POSITIVE_INFINITY &&
          failedCommit.credentialHash === credentialHash
        )
          throw failedCommit.error;
        const inFlight = refreshes.get(connection.id);
        if (inFlight) {
          await inFlight;
          return service.resolveCredential(connectionId, name, destination);
        }
        const refreshing = (async () => {
          const lock = options.locks.acquire(
            `auth:${connection.id}`,
            'oauth refresh',
          );
          try {
            // Re-read after acquiring the connection lock. Another source may already
            // have refreshed and rotated the refresh token.
            const latest = await options.store.getCredentialBundle(
              connection.id,
              name,
            );
            if (!latest || latest.value !== entry.value) {
              try {
                const current = JSON.parse(latest?.value ?? '{}') as Record<
                  string,
                  unknown
                >;
                if (typeof current.access_token === 'string')
                  return current.access_token;
              } catch {
                return latest?.value;
              }
            }
            if (!options.renewal) throw new CollectionError('POLICY_UNAVAILABLE');
            const decision = await options.renewal({
              tokenHost: new URL(profile.tokenEndpoint).hostname,
              profileId: profile.id,
              remainingSeconds: Math.max(0, Math.ceil((deadline-Date.now()) / 1000)),
              hasRefreshToken: typeof bundle.refresh_token === 'string' && !!bundle.refresh_token,
            }, stopping.signal);
            assertAvailable();
            if (decision.action === 'reuse' && deadline > Date.now()) return currentToken;
            if (decision.action !== 'refresh' || typeof bundle.refresh_token !== 'string' || !bundle.refresh_token)
              throw new CollectionError('AUTH_REAUTH_REQUIRED');
            if (Object.keys(profile.tokenParameters ?? {}).some(key =>
              key.toLowerCase() === decision.refreshField.toLowerCase()))
              throw new CollectionError('AUTH_OAUTH_PROFILE_INVALID');
            const response = await requestToken(connection,profile,{
              grant_type:'refresh_token',
              [decision.refreshField]:bundle.refresh_token,
            },decision.encoding ?? 'form');
            const data = (await response.json().catch(() => ({}))) as Record<
              string,
              unknown
            >;
            if (!response.ok) {
              if (data.error === 'invalid_grant')
                throw new CollectionError('AUTH_REAUTH_REQUIRED');
              throw new CollectionError(`HTTP_STATUS_${response.status}`);
            }
            if (typeof data.access_token !== 'string')
              throw new CollectionError('AUTH_OAUTH_RESPONSE_INVALID');
            const identity = await oidcIdentity(connection, profile, data);
            if (
              identity &&
              connection.accountKey &&
              identity.key !== connection.accountKey
            )
              throw new CollectionError('AUTH_ACCOUNT_MISMATCH');
            const merged = {
              ...bundle,
              ...data,
              profile_id: profile.id,
              refresh_token:
                typeof data.refresh_token === 'string'
                  ? data.refresh_token
                  : bundle.refresh_token,
            };
            const expiresAt =
              typeof data.expires_in === 'number'
                ? new Date(Date.now() + data.expires_in * 1000).toISOString()
                : null;
            // The provider may already have rotated its token. Hold this
            // connection lock and reuse the exact commit candidate; never
            // request another refresh merely because local persistence failed.
            const candidate = {
              connectionId: connection.id,
              secretName: name,
              bundle: merged,
              profileId: profile.id,
              expiresAt,
              metadata: JSON.stringify({
                profileId: profile.id,
                refreshedAt: nowIso(),
              }),
              credentialSetId: randomUUID(),
            };
            try {
              await options.store.updateOAuthBundle(candidate);
            } catch (error) {
              if (error instanceof CollectionError) throw error;
              await new Promise((resolve) => setTimeout(resolve, 100));
              try {
                await options.store.updateOAuthBundle(candidate);
              } catch {
                const failure = new CollectionError(
                  'AUTH_REAUTH_REQUIRED',
                  '刷新结果未能保存，请重新授权。',
                );
                refreshFailures.set(connection.id, {
                  credentialHash,
                  until: Number.POSITIVE_INFINITY,
                  error: failure,
                });
                throw failure;
              }
            }
            refreshFailures.delete(connection.id);
            return String((merged as Record<string, unknown>).access_token);
          } catch (error) {
            if (error instanceof CollectionError) {
              const code = authFailureCode(error.code);
              if (code)
                await options.store
                  .markFailure(connection.id, code)
                  .catch(() => {});
              throw error;
            }
            throw new CollectionError(
              'AUTH_REFRESH_FAILED',
              '凭据刷新未完成，请稍后重试。',
            );
          } finally {
            lock.release();
          }
        })();
        refreshes.set(connection.id, refreshing);
        try {
          return await refreshing;
        } finally {
          if (refreshes.get(connection.id) === refreshing)
            refreshes.delete(connection.id);
        }
      } finally {
        release();
      }
    },
    async cancelClient(clientId) {
      const previous = cancellingClients.get(clientId);
      if (previous) return previous;
      const pending = [...pendingLoginRequests].filter(
        (receipt) => receipt.clientId === clientId,
      );
      for (const receipt of pending) receipt.cancelled = true;
      const owned = [...sessions.values()].filter(
        (session) => (session.clientId ?? 'owner') === clientId,
      );
      for (const session of owned) cancelSession(session, 'cancelled');
      const cancelling = Promise.allSettled([
        ...pending.map((receipt) => receipt.promise),
        ...owned.map(async (session) => {
          await session.dispatch;
          await cleanup(session, true);
        }),
      ])
        .then(() => undefined)
        .finally(() => {
          cancellingClients.delete(clientId);
        });
      cancellingClients.set(clientId, cancelling);
      return cancelling;
    },
    async suspend() {
      if (closed) return draining;
      await (draining ??= drain());
      if (!closed) {
        stopping = new AbortController();
        startDigestKey = randomBytes(32);
        draining = undefined;
      }
    },
    close() {
      closed = true;
      return draining ??= drain();
    },
  };
  return service;
}
