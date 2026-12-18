import { randomUUID } from 'node:crypto';
import type { JsonValue } from '../modules/contracts.ts';

export type BusEvent = {
  id: string;
  topic: string;
  payload: JsonValue;
  source?: string;
  timestamp: string;
};

export type EventHandler = (event: BusEvent) => void | Promise<void>;

/** Minimal single-process in-memory Pub/Sub bus (KISS / Occam's razor). */
export function createEventBus(maxHistory = 200) {
  const listeners = new Map<string, Set<EventHandler>>();
  const history: BusEvent[] = [];

  function matchTopic(pattern: string, topic: string): boolean {
    if (pattern === '*' || pattern === topic) return true;
    if (pattern.endsWith('*')) {
      return topic.startsWith(pattern.slice(0, -1));
    }
    return false;
  }

  return {
    publish(topic: string, payload: JsonValue, source?: string): BusEvent {
      const event: BusEvent = {
        id: randomUUID(),
        topic,
        payload,
        ...(source ? { source } : {}),
        timestamp: new Date().toISOString(),
      };
      history.push(event);
      if (history.length > maxHistory) history.shift();

      for (const [pattern, handlers] of listeners.entries()) {
        if (!matchTopic(pattern, topic)) continue;
        for (const handler of handlers) {
          Promise.resolve()
            .then(() => handler(event))
            .catch((error) => {
              console.error(
                `[event-bus] subscriber error on "${topic}":`,
                error instanceof Error ? error.message : String(error),
              );
            });
        }
      }
      return event;
    },

    subscribe(pattern: string, handler: EventHandler): () => void {
      let set = listeners.get(pattern);
      if (!set) {
        set = new Set();
        listeners.set(pattern, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
        if (set?.size === 0) listeners.delete(pattern);
      };
    },

    recent(topicPrefix?: string, limit = 50): BusEvent[] {
      const matched = topicPrefix
        ? history.filter((e) => e.topic.startsWith(topicPrefix))
        : history;
      return matched.slice(-Math.max(1, Math.min(limit, maxHistory)));
    },

    patterns(): string[] {
      return [...listeners.keys()].sort();
    },

    clear() {
      listeners.clear();
      history.length = 0;
    },
  };
}

export type EventBus = ReturnType<typeof createEventBus>;
