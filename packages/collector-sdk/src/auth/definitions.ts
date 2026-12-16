/**
 * Dynamic authentication contract. This file is the single type source for
 * the auth guest compiler, the HTTP/MCP views and host-side validation.
 *
 * The event model is intentionally small: a driver handles one event at a
 * time and returns wait, complete or fail. Hosts own all persistent state,
 * browser objects, OAuth protocol internals and credential commits.
 */
export type AuthJson =
  null | boolean | number | string | AuthJson[] | { [key: string]: AuthJson };

/** Host-issued opaque handle. JSON copied from elsewhere is not valid. */
export type AuthRef = { ref: string };

export interface AuthInputEvent {
  type: 'input';
  interactionId: string;
  actionId: string;
  values: Record<string, string | boolean | AuthRef>;
}

export type AuthEvent =
  | { type: 'begin'; method: string }
  | AuthInputEvent
  | { type: 'timer'; key: string }
  | { type: 'callback'; channel: string; response: AuthRef }
  | {
      type: 'protocol';
      operation: AuthRef;
      status: 'completed' | 'denied' | 'failed';
      result?: AuthRef;
      errorCode?: string;
    }
  | { type: 'verify'; credentials: Record<string, AuthRef> }
  | { type: 'refresh'; credentials: Record<string, AuthRef>; data: AuthJson };

export interface AuthAssetView {
  assetId: string;
  resourceUri: string;
  mimeType: string;
}

export type DisplayBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; image: AuthAssetView; alt: string }
  | { type: 'code'; text: string; label: string; copyable: boolean }
  | {
      type: 'link';
      href: string;
      label: string;
      purpose: 'authorize' | 'help';
    };

export interface InputField {
  name: string;
  label: string;
  control: 'text' | 'password' | 'textarea' | 'select' | 'checkbox';
  sensitive: boolean;
  required: boolean;
  inputMode?: 'text' | 'email' | 'tel' | 'numeric' | 'url';
  autocomplete?: 'off' | 'one-time-code' | 'username';
  minLength?: number;
  maxLength?: number;
  options?: Array<{ value: string; label: string }>;
  help?: string;
}

export interface InteractionDraft {
  title: string;
  blocks: DisplayBlock[];
  fields: InputField[];
  actions: Array<{
    id: string;
    label: string;
    submitFields: string[];
    cooldownMs?: number;
  }>;
  expiresInMs?: number;
}

export type AuthOutput =
  | {
      outcome: 'wait';
      state: AuthJson;
      interaction?: InteractionDraft;
      clearInteraction?: boolean;
      wake?: { key: string; afterMs: number };
    }
  | {
      outcome: 'complete';
      credentials: Record<string, AuthRef>;
      verification:
        { status: 'unverified' } | { status: 'verified'; evidence: AuthRef };
      /** Host-issued identity evidence from verify/identify; never a user-provided identifier. */
      account?: AuthRef;
      /** Persisted custom renewal recipe: JSON without session refs/secrets and an ISO timestamp with timezone. Due non-OAuth credentials renew on their next host resolution. */
      refresh?: { data: AuthJson; notBefore: string };
    }
  | {
      outcome: 'fail';
      code: string;
      message: string;
      details?: Record<string, string | number | boolean>;
    };

export type SecureValue =
  | null
  | boolean
  | number
  | string
  | AuthRef
  | SecureValue[]
  | { [key: string]: SecureValue };

export interface AuthRequest {
  /** Optional lower request deadline; host ceilings still apply. */
  timeoutMs?: number;
  grant: string;
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, SecureValue>;
  /** Host injects only the access token of an opaque OAuth bundle as Bearer. */
  oauth2?: AuthRef;
  cookies?: AuthRef;
  query?: Record<string, SecureValue>;
  json?: SecureValue;
  form?: Record<string, SecureValue>;
  body?: SecureValue;
}

export interface SealedResponse {
  ref: AuthRef;
  status: number;
  public: AuthJson;
}

export interface AuthVerificationRule {
  status: number;
  pointer?: string;
  equals?: string | boolean | number;
  computation?: string;
  /** Extract a stable account ID from this successfully verified response. */
  accountPointer?: string;
  /** Stable identity namespace; defaults to the approved response origin. */
  accountAuthority?: string;
  /** Approved public name path in the original observation, preserved through computation. */
  accountNamePointer?: string;
}

/** Safe diagnostics: never includes a response body or credential. */
export type AccountResolution =
  | {
      status: 'resolved';
      account: AuthRef;
      source: AuthRef;
      identity: 'identified' | 'unknown';
    }
  | {
      status: 'unavailable';
      responseStatus?: number;
      reason:
        | 'transport'
        | 'permission'
        | 'unauthenticated'
        | 'response_mismatch'
        | 'missing_profile';
    };

export interface CallbackSpec {
  channel: string;
  stateParameter: string;
  expectedIssuer?: string;
  acceptedParameters: string[];
  mode: 'query' | 'form_post';
}

export interface OAuthBegin {
  profile: string;
  grant: 'authorization_code' | 'device_code';
  scopes?: string[];
  parameters?: Record<string, string>;
}

export interface ProtocolStart {
  operation: AuthRef;
  blocks: DisplayBlock[];
}

export type ProtocolStatus =
  | { status: 'pending' }
  | { status: 'completed'; credentials: AuthRef; evidence: AuthRef }
  | { status: 'denied' | 'failed'; errorCode: string };

export interface AuthSdk {
  application: {
    credentials(
      profile: string,
    ): Promise<{ clientId: string; clientSecret: AuthRef }>;
  };
  compute(options: { name: string; input: SecureValue }): Promise<AuthRef>;
  crypto: {
    digest(
      algorithm: 'sha256' | 'sha1' | 'md5',
      value: SecureValue,
    ): Promise<AuthRef>;
    hmac(
      algorithm: 'sha256' | 'sha512',
      key: AuthRef,
      value: SecureValue,
    ): Promise<AuthRef>;
  };
  http: { request(request: AuthRequest): Promise<SealedResponse> };
  values: {
    select(value: AuthRef, pointer: string): Promise<AuthRef>;
    format(
      value: SecureValue,
      encoding: 'text' | 'json' | 'form' | 'base64' | 'url',
    ): Promise<AuthRef>;
    test(
      value: AuthRef,
      rule: {
        op: 'exists' | 'equals' | 'matches';
        expected?: string;
        pattern?: string;
      },
    ): Promise<boolean>;
  };
  assets: {
    image(
      /** Encodes the complete public QR text within platform_contract.authLimits.qrTextCharacters; never truncates an authorization payload. */
      input: { response: AuthRef } | { qrText: string | AuthRef },
    ): Promise<AuthAssetView>;
  };
  cookies: {
    capture(options: { from?: AuthRef; output: string }): Promise<AuthRef>;
  };
  credentials: {
    normalize(
      value: AuthRef,
      format: 'secret' | 'cookie_header' | 'browser_cookies_json',
      output: string,
    ): Promise<AuthRef>;
    verify(
      source: AuthRequest | AuthRef,
      expect: AuthVerificationRule,
    ): Promise<AuthRef>;
    /** Resolve optional account metadata from an approved request or sealed observation; never verification evidence. */
    identify(
      source: AuthRequest | AuthRef,
      expect: AuthVerificationRule,
    ): Promise<AccountResolution>;
  };
  browser: {
    open(options: {
      url: string;
      credentials?: AuthRef;
      /** Omit to use the deployment's browser. */
      provider?: 'obscura' | 'chrome' | 'chromium';
    }): Promise<AuthRef>;
    command(
      page: AuthRef,
      name:
        | 'navigate'
        | 'click'
        | 'fill'
        | 'press'
        | 'wait'
        | 'extract'
        | 'network'
        | 'screenshot',
      args: Record<string, SecureValue>,
    ): Promise<SealedResponse>;
    evaluate(
      page: AuthRef,
      options: { expression: string; input: SecureValue },
    ): Promise<SealedResponse>;
    close(page: AuthRef): Promise<void>;
  };
  callbacks: {
    create(
      options: CallbackSpec,
    ): Promise<{ receiver: AuthRef; url: string; state: AuthRef }>;
  };
  links: {
    create(options: {
      origin: string;
      path: string;
      query?: Record<string, SecureValue>;
    }): Promise<string>;
  };
  oauth2: {
    begin(options: OAuthBegin): Promise<ProtocolStart>;
  };
  protocol: {
    status(operation: AuthRef): Promise<ProtocolStatus>;
  };
}

export interface AuthContext {
  event: AuthEvent;
  state: AuthJson;
  method: string;
  params: AuthJson;
  now: string;
  sdk: AuthSdk;
}

export type AuthHandler = (ctx: AuthContext) => Promise<AuthOutput>;

export interface AuthComputationContext {
  input: AuthJson;
  now: string;
  randomBytes(length: number): Promise<number[]>;
}
export type AuthComputation = (
  ctx: AuthComputationContext,
) => AuthJson | Promise<AuthJson>;

export interface LoginDriverMethod {
  id: string;
  label: string;
  description?: string;
  verification: 'required' | 'optional';
  outputs: string[];
  requiredCapabilities: string[];
}
export interface LoginDriverOutput {
  name: string;
  label: string;
  kind: 'secret' | 'cookies' | 'oauth2';
  required: boolean;
}
export interface LoginDriverDefinition {
  apiVersion: 1;
  methods: LoginDriverMethod[];
  defaultMethod: string;
  requiredCapabilities: string[];
  outputs: LoginDriverOutput[];
  /** Reviewed installation defaults; application identifiers/secrets are supplied by the owner. */
  setup?: AuthSetup;
}
export interface AuthSetup {
  instructions?: string;
  helpUrl?: string;
  params: AuthJson;
  policy: AuthBindingPolicy;
  credentialTargets: CredentialTarget[];
  oauthProfiles: Array<Omit<OAuthProfile, 'clientId' | 'clientSecretName'>>;
  useProxy: boolean;
}
export interface AuthSiteSetupView {
  driverHash: string;
  instructions?: string;
  helpUrl?: string;
  /** Reusable installation contexts; no user credentials or app secrets. */
  applications?: Array<{
    connectionId?: string;
    label: string;
    profiles: Array<{ id: string; clientId: string }>;
  }>;
  profiles: Array<{
    id: string;
    clientId: string;
    needsSecret: boolean;
    secretConfigured: boolean;
  }>;
}
export interface LoginDriverRecord {
  key: string;
  name: string;
  description: string;
  definition: LoginDriverDefinition;
  code: string;
  computations: Record<string, string>;
  codeHash: string;
  updatedAt: string;
}

export interface AuthBindingPolicy {
  network: Array<{
    id: string;
    origin: string;
    pathPrefix: string;
    methods: Array<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'>;
    publicResponsePaths: string[];
    displayResponse?: 'image';
  }>;
  browserOrigins: string[];
  cookieDomains: string[];
  externalOrigins: string[];
  callbackIssuers: string[];
  secretCompute: boolean;
  secretPageOrigins: string[];
  maxSessionSeconds: number;
}

export interface CredentialTarget {
  output: string;
  secretName: string;
  format: 'secret' | 'cookie_header' | 'browser_cookies_json' | 'oauth2';
  useAt: string[];
}

export interface OAuthProfile {
  id: string;
  authorizationEndpoint?: string;
  tokenEndpoint: string;
  deviceAuthorizationEndpoint?: string;
  issuer?: string;
  clientId: string;
  clientSecretName?: string;
  clientAuthentication: 'none' | 'client_secret_basic' | 'client_secret_post';
  scopes: string[];
  allowedParameters: string[];
  resourceOrigins: string[];
  tokenParameters?: Record<string, string>;
  oidc?: { issuer: string; jwksUri: string; audience: string };
}

export interface AuthConnectionRecord {
  id: string;
  label: string;
  driverKey: string;
  params: AuthJson;
  policy: AuthBindingPolicy;
  credentialTargets: CredentialTarget[];
  oauthProfiles: OAuthProfile[];
  defaultMethod: string | null;
  useProxy: boolean;
  lastCompletedMethod: string | null;
  accountKey: string | null;
  accountName: string | null;
  authContextKey: string;
  verifiedAt: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AuthMethodView {
  id: string;
  label: string;
  description?: string;
  /** Required credential outputs are saved on this connection. */
  configured?: boolean;
  /** Masked preview like `abcd****wxyz`; never the full secret. */
  preview?: string;
  verification: 'required' | 'optional';
  available: boolean;
  unavailableReason?: string;
  requiredCapabilities: string[];
}
export interface AuthCredentialPreview {
  name: string;
  label: string;
  kind: 'secret' | 'cookies' | 'oauth2';
  preview: string;
  expiresAt: string | null;
}
export interface AuthSiteView {
  key: string;
  name: string;
  methods: AuthMethodView[];
  defaultMethod: string | null;
  accounts: AuthConnectionView[];
  canLogin: boolean;
  canSetup?: boolean;
  unboundSourceCount: number;
}
export interface AuthConnectionView extends AuthConnectionRecord {
  /** Independent of credential validity and the availability of a display name. */
  identity: 'identified' | 'unknown';
  id: string;
  label: string;
  driverKey: string;
  driverHash: string;
  /** Logical credential previews; equivalent Cookie representations share one entry. */
  credentials: AuthCredentialPreview[];
  methods: AuthMethodView[];
  defaultMethod: string | null;
  error?: {
    code: string;
    message: string;
    details?: Record<string, string | number | boolean | null>;
  };
  sourceIds: string[];
  sourceNames: string[];
  secretNames: string[];
  configured: boolean;
  lastCompletedMethod: string | null;
  verification:
    'not_configured' | 'unverified' | 'verified' | 'invalid' | 'expired';
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface InteractionView extends InteractionDraft {
  id: string;
  expiresAt: string;
}
export interface LoginBase {
  sessionId: string;
  connectionId: string;
  driverKey: string;
  driverHash: string;
  method: string;
  createdAt: string;
  expiresAt: string;
  fallbackUrl: string;
  pollAfterMs: number;
}
export interface LoginResult {
  credentialsSaved: true;
  identity: 'identified' | 'unknown';
  verification: 'verified' | 'unverified';
  connectionId: string;
  savedAt: string;
  expiresAt?: string;
}
export type LoginSessionView = LoginBase &
  (
    | {
        status: 'waiting_user';
        interaction: InteractionView;
        error?: {
          code: string;
          message: string;
          details?: Record<string, string | number | boolean | null>;
        };
      }
    | { status: 'validating' }
    | { status: 'succeeded'; result: LoginResult; finishedAt: string }
    | {
        status: 'failed' | 'expired' | 'cancelled';
        error: {
          code: string;
          message: string;
          details?: Record<string, string | number | boolean | null>;
        };
        finishedAt: string;
      }
  );
