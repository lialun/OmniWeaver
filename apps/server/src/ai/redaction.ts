const sensitive =
  /^(?:password|passwd|token|access_token|refresh_token|apiKey|api_key|authorization|cookie|cookies|secret|client_secret|device_code|code_verifier|otp|values)$/i;
export function redact(
  value: unknown,
  secrets: string[] = [],
  structuredData = false,
): unknown {
  if (typeof value === 'string') {
    let text = value;
    for (const secret of secrets)
      if (secret) text = text.split(secret).join('[redacted]');
    return text
      .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
      .replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [redacted]')
      .replace(/([?&](?:code|authcode|token|access_token|refresh_token|signature|x-amz-signature|key)=)[^&\s"'<>\)\]\\]+/gi, '$1[redacted]')
      .replace(
        /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|cookie|authorization)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
        '$1[redacted]',
      );
  }
  if (Array.isArray(value))
    return value.map((v) => redact(v, secrets, structuredData));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        sensitive.test(k) && !(structuredData && k.toLowerCase() === 'values')
          ? '[redacted]'
          : redact(v, secrets, structuredData),
      ]),
    );
  return value;
}
/** `values` is an opaque credential map in login submissions, but an ordinary
 * column in structured records. Other secret fields and string rules still apply. */
export const redactData = (value: unknown, secrets: string[] = []) =>
  redact(value, secrets, true);
