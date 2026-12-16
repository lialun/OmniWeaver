import { createHash } from 'node:crypto';
// Clients and JSONB may reorder object keys. Arrays and source text are ordered.
export function packageDigest(input: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify(input, (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, value[key]]),
            )
          : value,
      ),
    )
    .digest('hex');
}
