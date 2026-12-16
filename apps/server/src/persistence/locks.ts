import { CollectionError } from '@omniweaver/collector-engine';

/**
 * Single-process business locks. They protect writes, not stale reads:
 * callers always merge/validate inside the lock and last write wins.
 */
export function createLockManager() {
  const held = new Map<string, { at: number; action: string; token: symbol }>();
  return {
    acquire(key: string, action: string) {
      if (held.has(key)) {
        const current = held.get(key)!;
        const code = key.startsWith('auth:')
          ? 'AUTH_BUSY'
          : key.startsWith('source:')
            ? 'SOURCE_BUSY'
            : key.startsWith('task:')
              ? 'TASK_BUSY'
              : key.startsWith('research:')
                ? 'RESEARCH_BUSY'
                : 'RESOURCE_BUSY';
        throw new CollectionError(
          code,
          `resource is busy with ${current.action}`,
        );
      }
      const token = Symbol(key);
      held.set(key, { at: Date.now(), action, token });
      return {
        release: () => {
          if (held.get(key)?.token !== token) return;
          held.delete(key);
        },
        token,
      };
    },
    has(key: string) {
      return held.has(key);
    },
    keys() {
      return [...held.keys()];
    },
    describe(key: string) {
      return held.get(key);
    },
  };
}
export type LockManager = ReturnType<typeof createLockManager>;
