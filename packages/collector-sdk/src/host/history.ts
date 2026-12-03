import { z } from 'zod';
import type { HistoryItem, JsonValue } from '../contracts/definitions.ts';
import { SdkError } from './errors.ts';

/** The engine binds the current source outside the sandbox. No caller-provided source ID. */
export interface HistoryReader {
  lookup(externalIds: string[]): Promise<HistoryItem[]>;
  excluded(externalIds: string[]): Promise<string[]>;
  recent(limit: number): Promise<HistoryItem[]>;
}

const lookupArgs = z.tuple([z.array(z.string().min(1).max(1024)).max(200)]);
const recentArgs = z.tuple([
  z.object({ limit: z.number().int().min(1).max(200).default(50) }).strict(),
]);

export function createHistoryCapabilities(reader: HistoryReader) {
  function parseIds(args: JsonValue[]) {
    const parsed = lookupArgs.safeParse(args);
    if (!parsed.success) throw new SdkError('INVALID_HISTORY_ARGUMENT');
    return [...new Set(parsed.data[0])];
  }
  const guarded =
    (operation: (args: JsonValue[]) => Promise<HistoryItem[] | string[]>) =>
    async (args: JsonValue[], signal: AbortSignal): Promise<JsonValue> => {
      if (signal.aborted) throw new SdkError('HISTORY_CANCELLED');
      try {
        const items = await operation(args);
        if (signal.aborted) throw new SdkError('HISTORY_CANCELLED');
        // Never silently truncate records: callers must ask for fewer items if necessary.
        if (JSON.stringify(items).length > 1024 * 1024)
          throw new SdkError('HISTORY_RESULT_TOO_LARGE');
        return items as unknown as JsonValue;
      } catch (error) {
        if (error instanceof SdkError) throw error;
        // Database exceptions can contain paths, SQL, or connection information.
        throw new SdkError('HISTORY_QUERY_FAILED');
      }
    };
  return {
    'history.lookup': guarded(async (args) => {
      const ids = parseIds(args);
      return ids.length ? reader.lookup(ids) : [];
    }),
    'history.excluded': guarded(async (args) => {
      const ids = parseIds(args);
      if (!ids.length) return [];
      const excluded = new Set(await reader.excluded(ids));
      return ids.filter((id) => excluded.has(id));
    }),
    'history.recent': guarded(async (args) => {
      const parsed = recentArgs.safeParse(args);
      if (!parsed.success) throw new SdkError('INVALID_HISTORY_ARGUMENT');
      return reader.recent(parsed.data[0].limit);
    }),
  };
}
