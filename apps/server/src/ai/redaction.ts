import { createSecretMask } from '@omniweaver/runtime';

const sensitive =
  /^(?:password|passwd|token|access_token|refresh_token|apiKey|api_key|authorization|cookie|cookies|secret|client_secret|device_code|code_verifier|otp|values)$/i;
// Cached business values written by the former heuristic transform are not equivalent.
export const businessDataRevision = 'opaque-json-v2';
export function redact(
  value: unknown,
  secrets: string[] = [],
  structuredData = false,
): unknown {
  return transform(value, createSecretMask(secrets), structuredData);
}
function transform(
  value: unknown,
  mask: (text: string) => string,
  structuredData: boolean,
): unknown {
  if (typeof value === 'string') {
    const text = mask(value);
    if (structuredData) return text;
    return text
      .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
      .replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [redacted]')
      .replace(
        /([?&](?:code|authcode|token|access_token|refresh_token|signature|x-amz-signature|key)=)[^&\s"'<>\)\]\\]+/gi,
        '$1[redacted]',
      )
      .replace(
        /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|cookie|authorization)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
        '$1[redacted]',
      );
  }
  if (Array.isArray(value))
    return value.map((v) => transform(v, mask, structuredData));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        mask(k),
        !structuredData && sensitive.test(k)
          ? '[redacted]'
          : transform(v, mask, structuredData),
      ]),
    );
  return value;
}
/** Business JSON is opaque: column names and prose are not credential evidence.
 * Auth/diagnostic messages use redact; actual known secrets remain protected here. */
export function redactData(value: unknown, secrets: string[] = []): unknown {
  if (!secrets.some(Boolean)) return value;
  // Normalize host values exactly like the JSON boundary before masking, including
  // toJSON/Date values and omitted undefined properties.
  const encoded = JSON.stringify(value);
  return encoded === undefined
    ? undefined
    : redact(JSON.parse(encoded), secrets, true);
}
