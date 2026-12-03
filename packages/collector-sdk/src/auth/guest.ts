/**
 * Trusted guest factory for dynamic authentication drivers. It exposes only
 * the AuthSdk surface; every method is a host capability call. No Node,
 * browser object, database or filesystem reference is reachable from here.
 */
export const authContextFactory = `(input, call) => {
  const sdk = Object.freeze({
    application: Object.freeze({ credentials: profile => call('auth.application.credentials', [profile]) }),
    compute: options => call('auth.compute', [options]),
    crypto: Object.freeze({
      digest: (algorithm, value) => call('auth.crypto.digest', [algorithm, value]),
      hmac: (algorithm, key, value) => call('auth.crypto.hmac', [algorithm, key, value])
    }),
    http: Object.freeze({
      request: request => call('auth.http.request', [request])
    }),
    values: Object.freeze({
      select: (value, pointer) => call('auth.values.select', [value, pointer]),
      format: (value, encoding) => call('auth.values.format', [value, encoding]),
      test: (value, rule) => call('auth.values.test', [value, rule])
    }),
    assets: Object.freeze({
      image: input => call('auth.assets.image', [input])
    }),
    cookies: Object.freeze({
      capture: options => call('auth.cookies.capture', [options])
    }),
    credentials: Object.freeze({
      normalize: (value, format, output) => call('auth.credentials.normalize', [value, format, output]),
      verify: (request, expect) => call('auth.credentials.verify', [request, expect]),
      identify: (request, expect) => call('auth.credentials.identify', [request, expect])
    }),
    browser: Object.freeze({
      open: options => call('auth.browser.open', [options]),
      command: (page, name, args) => call('auth.browser.command', [page, name, args]),
      evaluate: (page, options) => call('auth.browser.evaluate', [page, options]),
      close: page => call('auth.browser.close', [page])
    }),
    callbacks: Object.freeze({
      create: options => call('auth.callbacks.create', [options])
    }),
    links: Object.freeze({
      create: options => call('auth.links.create', [options])
    }),
    oauth2: Object.freeze({
      begin: options => call('auth.oauth2.begin', [options])
    }),
    protocol: Object.freeze({
      status: operation => call('auth.protocol.status', [operation])
    })
  });
  return Object.freeze({
    event: input.event,
    state: input.state,
    method: input.method,
    params: input.params,
    now: input.now,
    sdk
  });
}`;

export const authEntryCheck = `import entry from './entry.js';
import type { AuthHandler } from '@omniweaver/collector-sdk/auth';
const checked: AuthHandler = entry;
export { checked };`;

export const authComputationEntryCheck = `import entry from './entry.js';
import type { AuthComputation } from '@omniweaver/collector-sdk/auth';
const checked: AuthComputation = entry;
export { checked };`;

export const computationContextFactory = `(input, call) => Object.freeze({
  input: input.input,
  now: input.now,
  randomBytes: length => call('auth.randomBytes', [length])
})`;
