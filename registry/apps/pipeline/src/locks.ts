import type { EventEnvelope, Json } from "@omniweaver/sdk";
import type { NodeConflictPolicy, PipelineItem, PipelineNodeRow } from "./types.ts";

type NodeLockWaiter = {
  grant: () => void;
  cancel: (err: Error) => void;
};

type NodeLockBucket = {
  limit: number;
  active: number;
  waiters: NodeLockWaiter[];
};

export const nodeLockBuckets = new Map<string, NodeLockBucket>();

function readNestedField(obj: unknown, dotPath: string): string {
  if (!obj || typeof obj !== 'object') return '';
  const parts = dotPath.split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || Array.isArray(cur)) return '';
    cur = (cur as Record<string, unknown>)[p];
  }
  if (cur === null || cur === undefined) return '';
  if (typeof cur === 'string' || typeof cur === 'number' || typeof cur === 'boolean') {
    return String(cur).trim();
  }
  return '';
}

function resolveSinglePartForItem(
  exprPart: string,
  item: PipelineItem | null,
  config: Record<string, Json>,
  parentEvent: EventEnvelope | null | undefined,
): string {
  const token = exprPart.trim();
  if (!token || token === 'global') return 'global';
  if (token === 'origin') {
    if (parentEvent?.origin) return parentEvent.origin;
    const sid = item ? readNestedField(item, 'sourceId') || readNestedField(item, 'sourceKey') : '';
    return sid ? `ingest:source:${sid}` : 'global';
  }
  if (token === 'app') return parentEvent?.app || 'global';
  if (token === 'type') return parentEvent?.type || 'global';
  if (token === 'record') return parentEvent?.record || 'global';
  if (token.startsWith('config.')) {
    return readNestedField(config, token.slice(7)) || 'default';
  }
  if (token.startsWith('event.')) {
    return readNestedField(parentEvent, token.slice(6)) || 'default';
  }
  const itemPath = token.startsWith('item.') ? token.slice(5) : token;
  return (item ? readNestedField(item, itemPath) : '') || 'default';
}

export function resolveNodeLockKeys(
  node: Pick<PipelineNodeRow, 'node_id' | 'concurrency_key' | 'concurrency_limit'>,
  items: PipelineItem[],
  config: Record<string, Json>,
  parentEvent: EventEnvelope | null | undefined,
): string[] {
  const limit = Number(node.concurrency_limit ?? 0);
  const rawExpr = String(node.concurrency_key ?? 'none').trim();
  if (!Number.isFinite(limit) || limit <= 0 || !rawExpr || rawExpr === 'none') {
    return [];
  }
  const parts = rawExpr.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return [];

  const keySet = new Set<string>();
  const sampleItems: Array<PipelineItem | null> = items.length > 0 ? items : [null];
  for (const it of sampleItems) {
    const resolved = parts.map((p) => resolveSinglePartForItem(p, it, config, parentEvent)).join('|');
    keySet.add(`${node.node_id}::${resolved}`);
  }
  // Lexicographical lock ordering eliminates cross-batch deadlocks mathematically
  return [...keySet].sort();
}

function releaseSingleBucketKey(bucketKey: string) {
  const b = nodeLockBuckets.get(bucketKey);
  if (!b) return;
  while (b.waiters.length > 0) {
    const next = b.waiters.shift()!;
    next.grant();
    return;
  }
  b.active = Math.max(0, b.active - 1);
  if (b.active === 0 && b.waiters.length === 0) {
    nodeLockBuckets.delete(bucketKey);
  }
}

async function acquireSingleBucketKey(
  bucketKey: string,
  limit: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new Error('节点排队等待锁期间运行已中止');
  }
  let b = nodeLockBuckets.get(bucketKey);
  if (!b) {
    b = { limit, active: 0, waiters: [] };
    nodeLockBuckets.set(bucketKey, b);
  } else {
    b.limit = limit;
  }
  if (b.active < limit && b.waiters.length === 0) {
    b.active += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      detachWaiter();
      reject(new Error('节点排队等待锁期间收到中止信号'));
    };
    const waiter: NodeLockWaiter = {
      grant: () => {
        if (settled) {
          releaseSingleBucketKey(bucketKey);
          return;
        }
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      cancel: (err: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
    };
    const detachWaiter = () => {
      const cur = nodeLockBuckets.get(bucketKey);
      if (!cur) return;
      const idx = cur.waiters.indexOf(waiter);
      if (idx >= 0) cur.waiters.splice(idx, 1);
      if (cur.active === 0 && cur.waiters.length === 0) {
        nodeLockBuckets.delete(bucketKey);
      }
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      detachWaiter();
      reject(new Error(`节点等待分区锁超时（>${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    b!.waiters.push(waiter);
  });
}

export async function acquireNodeLocks(params: {
  keys: string[];
  limit: number;
  onConflict: NodeConflictPolicy;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ acquired: boolean; lockWaitMs: number; release: () => void }> {
  const { keys, limit, onConflict, timeoutMs, signal } = params;
  if (!keys.length || limit <= 0) {
    return { acquired: true, lockWaitMs: 0, release: () => {} };
  }

  if (onConflict === 'drop' || onConflict === 'passthrough') {
    for (const k of keys) {
      const b = nodeLockBuckets.get(k);
      if (b && (b.active >= limit || b.waiters.length > 0)) {
        return { acquired: false, lockWaitMs: 0, release: () => {} };
      }
    }
    for (const k of keys) {
      let b = nodeLockBuckets.get(k);
      if (!b) {
        b = { limit, active: 1, waiters: [] };
        nodeLockBuckets.set(k, b);
      } else {
        b.limit = limit;
        b.active += 1;
      }
    }
    let released = false;
    return {
      acquired: true,
      lockWaitMs: 0,
      release: () => {
        if (released) return;
        released = true;
        for (let i = keys.length - 1; i >= 0; i--) {
          releaseSingleBucketKey(keys[i]);
        }
      },
    };
  }

  const waitStart = Date.now();
  const acquiredKeys: string[] = [];
  try {
    for (const k of keys) {
      const elapsed = Date.now() - waitStart;
      const remMs = Math.max(250, timeoutMs - elapsed);
      await acquireSingleBucketKey(k, limit, remMs, signal);
      acquiredKeys.push(k);
    }
  } catch (err) {
    for (let i = acquiredKeys.length - 1; i >= 0; i--) {
      releaseSingleBucketKey(acquiredKeys[i]);
    }
    throw err;
  }

  let released = false;
  return {
    acquired: true,
    lockWaitMs: Date.now() - waitStart,
    release: () => {
      if (released) return;
      released = true;
      for (let i = acquiredKeys.length - 1; i >= 0; i--) {
        releaseSingleBucketKey(acquiredKeys[i]);
      }
    },
  };
}
