// Only committed changes reach connected clients. Transport failures must
// never invalidate a durable commit or prevent other clients from syncing.
export function catalogChanges() {
  const listeners = new Set<() => void>();
  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }
  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        console.error('Application catalog listener failed');
      }
    }
  }
  return { subscribe, notify };
}
