/** Bounded read state for one management session; host services remain authoritative. */
export class TopicSession {
  private entries = new Map<
    string,
    { value?: unknown; at: number; pending?: Promise<unknown>; error?: boolean }
  >();
  private readonly resources = new Set([
    '/tasks',
    '/tables',
    '/topics',
    '/research/tasks',
    '/sources/catalog',
  ]);
  constructor(
    private api: <T>(path: string) => Promise<T>,
    readonly lifetime = 20_000,
  ) {}
  clear() {
    this.entries.clear();
  }
  refresh() {
    for (const [path, entry] of this.entries)
      this.entries.set(path, { value: entry.value, at: 0 });
  }
  failed(paths: string[]) {
    return paths.some((path) => this.entries.get(path)?.error);
  }
  read = async <T>(path: string): Promise<T> => {
    if (!this.resources.has(path)) return this.api<T>(path);
    let entry = this.entries.get(path);
    if (entry?.value !== undefined && Date.now() - entry.at < this.lifetime)
      return structuredClone(entry.value) as T;
    if (!entry) {
      entry = { at: 0 };
      this.entries.set(path, entry);
    }
    const owned = entry;
    if (!owned.pending) {
      owned.pending = this.api<T>(path)
        .then((value) => {
          const data = value as { sources?: unknown; items?: unknown };
          if (
            !Array.isArray(
              path === '/sources/catalog' ? data.sources : data.items,
            )
          )
            throw Error('Topic metadata unavailable');
          if (this.entries.get(path) === owned) {
            owned.value = value;
            owned.at = Date.now();
            owned.error = false;
          }
          return value;
        })
        .catch((error) => {
          owned.error = true;
          if (owned.value !== undefined) return owned.value;
          throw error;
        })
        .finally(() => {
          owned.pending = undefined;
        });
    }
    return structuredClone(await owned.pending) as T;
  };
  prefetch() {
    void Promise.allSettled(
      ['/tasks', '/tables', '/research/tasks', '/sources/catalog'].map((path) =>
        this.read(path),
      ),
    );
  }
}
