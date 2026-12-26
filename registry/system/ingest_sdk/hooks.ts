import type { IngestHostHooks } from './types.ts';

const HOOKS_KEY = '__omniweaver_ingest_host_hooks_v2__';

export function registerIngestHostHooks(hooks: IngestHostHooks): void {
  (globalThis as Record<string, unknown>)[HOOKS_KEY] = hooks;
}

export function getIngestHostHooks(): IngestHostHooks | null {
  return ((globalThis as Record<string, unknown>)[HOOKS_KEY] as IngestHostHooks | undefined) ?? null;
}
