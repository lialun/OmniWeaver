import { CollectionError } from './contracts.ts';
import {
  CapabilityError,
  CompilationError,
  ExecutionError,
  textPrefix,
} from '@omniweaver/runtime';
import { SdkError } from '@omniweaver/collector-sdk/host';

/** Credential failures that mean "the saved login is no longer usable". */
const EXPIRED = new Set([
  'SOURCE_AUTH_REQUIRED',
  'AUTH_REQUIRED',
  'AUTH_EXPIRED',
  'AUTH_REAUTH_REQUIRED',
  'LOGIN_INVALID_CREDENTIALS',
  'INVALID_CREDENTIALS',
  'SECRET_NOT_FOUND',
  'UNAUTHORIZED',
  'HTTP_STATUS_401',
  'HTTP_STATUS_403',
]);
/** Credential failures that mean "the saved value is not usable as stored". */
const INVALID = new Set(['AUTH_CREDENTIAL_INVALID', 'BROWSER_SESSION_INVALID']);

/** Stable code placed at the start of every stored failure. */
const CODE = /^([A-Z][A-Z0-9_]{2,})(?::\s*([\s\S]*))?$/;
/** Guest failure helper: `ctx.fail(code, message)`. */
const COLLECTOR = /^COLLECTOR_ERROR:([A-Z][A-Z0-9_]{2,}):([\s\S]*)$/;

/** A user-visible failure message is one short line; stacks never survive. */
function line(value: string): string {
  return textPrefix((value.split(/\r?\n/)[0] ?? '').trim(), 160);
}

/**
 * Read already-public diagnostics or a stored failure, never a host exception.
 * Guest code can only carry strings across the sandbox boundary, so the shapes
 * are: `COLLECTOR_ERROR:CODE: message`, `CODE` and `CODE: message`. Anything
 * else becomes `COLLECTION_FAILED` with one line of context.
 */
export function failureOf(
  raw: string | null | undefined,
): CollectionError | null {
  if (raw === null || raw === undefined) return null;
  const text = raw.trim();
  if (!text) return null;

  const collector = COLLECTOR.exec(text);
  if (collector)
    return new CollectionError(
      collector[1],
      line(collector[2]) || collector[1],
    );

  const code = CODE.exec(text);
  if (code) return new CollectionError(code[1], line(code[2] ?? '') || code[1]);

  return new CollectionError(
    'COLLECTION_FAILED',
    line(text) || 'COLLECTION_FAILED',
  );
}

/** Only explicitly public failures may carry diagnostics out of the host.
 * Host-only phases can supply a fixed category for otherwise private errors.
 */
export function toCollectionError(
  error: unknown,
  unknownCode = 'COLLECTION_FAILED',
  sanitize?: (message: string) => string,
): CollectionError {
  if (error instanceof CollectionError) {
    if (!sanitize) return error;
    return new CollectionError(
      sanitize(error.code) === error.code ? error.code : unknownCode,
      sanitize(error.message),
    );
  }
  if (
    error instanceof ExecutionError ||
    error instanceof CompilationError ||
    error instanceof SdkError ||
    error instanceof CapabilityError
  )
    return failureOf(sanitize ? sanitize(error.message) : error.message) ?? new CollectionError('COLLECTION_FAILED');
  return new CollectionError(unknownCode);
}

/** `CODE` alone when the message adds nothing, otherwise `CODE: message`. */
export function formatFailure(failure: CollectionError): string {
  return failure.message === failure.code
    ? failure.code
    : `${failure.code}: ${failure.message}`;
}

/** Stable code for repair eligibility; never returns diagnostics. */
export function failureCodeOf(error: string | null | undefined): string | null {
  return failureOf(error)?.code ?? null;
}

/**
 * Extract a stable credential-failure code from a run/driver error message.
 * Callers only persist the returned code so status views never store raw
 * diagnostics.
 */
export function authFailureCode(message: string): string | undefined {
  const code = failureOf(message)?.code;
  return code && (EXPIRED.has(code) || INVALID.has(code)) ? code : undefined;
}

/** `expired` is shown as 已过期; every other credential failure as 异常. */
export function credentialStatus(code: string): 'expired' | 'invalid' {
  return EXPIRED.has(code) ? 'expired' : 'invalid';
}
