import { AsyncLocalStorage } from 'node:async_hooks';
import type { Json, AppContext } from '@omniweaver/sdk';
import { absorb_cookies, formatBrowserCookiesForAbsorb, get_credentials } from '@omniweaver/apps/accounts';
import { withBrowserPage } from '@omniweaver/apps/browser';
import {
  buildSourceAssetRelPath,
  registerIngestHostHooks,
  type ArchivedAsset,
  type BrowserCookie,
  type BrowserProvider,
  type ExistingItemSnapshot,
} from '@omniweaver/apps/ingest_sdk';

export type DryRunTrap = {
  realSourceId: string | null;
  archivedAssets: Array<{ sha256: string; relPath: string; contentType: string; bytes: number; sourceUrl?: string }>;
};

export type ActiveIngestExecutionCtx = {
  sourceId: string;
  authConnectionId?: string | null;
};

const dryRunTraps = new Map<string, DryRunTrap>();
const activeExecutionStorage = new AsyncLocalStorage<ActiveIngestExecutionCtx>();

export function runWithActiveIngestSource<T>(
  sourceId: string,
  fn: () => Promise<T>,
  authConnectionId?: string | null,
): Promise<T> {
  return activeExecutionStorage.run({ sourceId, authConnectionId: authConnectionId ?? null }, fn);
}

export function registerDryRunTrap(previewSourceId: string, trap: DryRunTrap): () => void {
  dryRunTraps.set(previewSourceId, trap);
  return () => {
    dryRunTraps.delete(previewSourceId);
  };
}

export function ensureIngestHostHooks(hostCtx: AppContext): void {
  registerIngestHostHooks({
    async storeAsset(input): Promise<ArchivedAsset> {
      const store = activeExecutionStorage.getStore();
      const effectiveSourceId = (input.sourceId && input.sourceId.trim()) || store?.sourceId || 'unknown';
      const relPath = buildSourceAssetRelPath(effectiveSourceId, input.sha256, input.ext, input.publishedAt);
      const url = hostCtx.files.url(relPath);
      const trap = dryRunTraps.get(effectiveSourceId);
      if (trap) {
        trap.archivedAssets.push({
          sha256: input.sha256,
          relPath,
          contentType: input.contentType,
          bytes: input.bytes,
          sourceUrl: input.sourceUrl,
        });
        return {
          relPath,
          url,
          contentType: input.contentType,
          bytes: input.bytes,
        };
      }
      await hostCtx.files.write(relPath, input.buffer);
      return {
        relPath,
        url,
        contentType: input.contentType,
        bytes: input.bytes,
      };
    },
    async absorbCookies(connectionId: string, setCookies: string[]): Promise<void> {
      await absorb_cookies(hostCtx, { connectionId, setCookies });
    },
    async getCredentials(connectionId: string): Promise<Record<string, Json>> {
      const res = await get_credentials(hostCtx, { connectionId });
      return (res?.credentials as Record<string, Json>) ?? {};
    },
    async lookupItems(sourceId: string, externalIds: string[]): Promise<ExistingItemSnapshot[]> {
      if (dryRunTraps.has(sourceId)) return [];
      const cleanIds = externalIds.filter((x) => typeof x === 'string' && x.length > 0);
      if (!cleanIds.length) return [];
      const rows: ExistingItemSnapshot[] = [];
      for (let i = 0; i < cleanIds.length; i += 500) {
        const chunk = cleanIds.slice(i, i + 500);
        const res = await hostCtx.db.query(
          `SELECT external_id, enrich_status, title, summary, content_text, content_html, attachments_json, extra_json, published_at
           FROM ingest_items
           WHERE source_id=$1 AND external_id = ANY($2::text[]) AND deleted_at IS NULL`,
          [sourceId, chunk],
          chunk.length,
        );
        rows.push(...(res.rows as unknown as ExistingItemSnapshot[]));
      }
      return rows;
    },
    async fetchViaBrowser(
      _callerCtx: AppContext,
      options: {
        provider: BrowserProvider;
        url: string;
        useProxy?: boolean;
        cookies?: BrowserCookie[];
        authConnectionId?: string | null;
        timeoutMs?: number;
      },
    ): Promise<string> {
      const store = activeExecutionStorage.getStore();
      const activeConnId = options.authConnectionId ?? store?.authConnectionId ?? null;
      const isPreview = Boolean(store?.sourceId && dryRunTraps.has(store.sourceId));
      return withBrowserPage(
        hostCtx,
        { provider: options.provider, useProxy: options.useProxy, cookies: options.cookies },
        async (page, context) => {
          const navRes = await page.goto(options.url, { waitUntil: 'domcontentloaded', timeout: options.timeoutMs ?? 25000 });
          await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
          const html = await page.content();
          if (activeConnId && !isPreview && (!navRes || navRes.status() < 400)) {
            let hostRoot = '';
            try {
              const parts = new URL(options.url).hostname.split('.');
              hostRoot = parts.length >= 2 ? parts.slice(-2).join('.') : parts.join('.');
            } catch {
              // ignore invalid URL
            }
            const fresh = await context.cookies().catch(() => []);
            const setCookies = formatBrowserCookiesForAbsorb(fresh, hostRoot || undefined);
            if (setCookies.length > 0) {
              await absorb_cookies(hostCtx, { connectionId: activeConnId, setCookies }).catch(() => {});
            }
          }
          return html;
        },
      );
    },
  });
}

