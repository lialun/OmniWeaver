import { CollectionError } from './contracts.ts';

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
  return (value.split(/\r?\n/)[0] ?? '').trim().slice(0, 160);
}

/**
 * Read the stable `code` (and optional user message) out of a failure text.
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

/** Turn any thrown value into the one failure contract used everywhere. */
export function toCollectionError(error: unknown): CollectionError {
  if (error instanceof CollectionError) return error;
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'COLLECTION_FAILED';
  return failureOf(raw) ?? new CollectionError('COLLECTION_FAILED');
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

export function isCredentialFailure(code: string): boolean {
  return EXPIRED.has(code) || INVALID.has(code);
}

/** `expired` is shown as 已过期; every other credential failure as 异常. */
export function credentialStatus(code: string): 'expired' | 'invalid' {
  return EXPIRED.has(code) ? 'expired' : 'invalid';
}
