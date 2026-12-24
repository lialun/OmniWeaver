import type { JsonValue } from '../apps/contracts.ts';
import { parseRecordId, uuidv7 } from '../kernel/ids.ts';

/**
 * Platform-wide 8-field Standard Pub/Sub Event Envelope:
 * 7 mandatory fixed framework header fields + 1 free-form business `data` field.
 */
export type EventEnvelope<TData extends JsonValue = JsonValue> = {
  id: string;
  time: string;
  type: string;
  app: string;
  record: string | null;
  origin: string | null;
  trace: string[];
  data: TData;
};

export type DataFieldOperator = {
  $eq?: JsonValue;
  $ne?: JsonValue;
  $in?: JsonValue[];
  $any?: JsonValue[];
  $all?: JsonValue[];
  $exists?: boolean;
  $gt?: number;
  $gte?: number;
  $lt?: number;
  $lte?: number;
};

export type DataFieldPredicate = JsonValue | DataFieldOperator;

export type EventSubscriptionFilter = {
  type?: string | string[];
  app?: string | string[];
  record?: string | string[];
  origin?: string | string[];
  data?: Record<string, DataFieldPredicate>;
};

export type PublishOptions = {
  app: string;
  record?: string | null;
  origin?: string | null;
  parentEvent?: Pick<EventEnvelope, 'id' | 'record' | 'origin' | 'trace'> | null;
  traceNode?: string;
};

export type SubscribeOptions = {
  subscriberId?: string;
  concurrency?: number;
  bufferSize?: number;
  nonBlockingStream?: boolean;
};

export type ExtractedEventDependency = {
  toKind: 'app' | 'record';
  toId: string;
  via: string;
};

export type EventHandler = (event: EventEnvelope) => void | Promise<void>;

const DEFAULT_SUBSCRIBER_CONCURRENCY = 32;
const DEFAULT_SUBSCRIBER_BUFFER_SIZE = 4096;
const MAX_TRACE_HOPS = 16;

function matchPattern(pattern: string, value: string): boolean {
  if (pattern === '*' || pattern === value) return true;
  if (pattern.endsWith('*')) {
    return value.startsWith(pattern.slice(0, -1));
  }
  return false;
}

function matchStringOrList(expected: string | string[] | undefined, actual: string | null): boolean {
  if (expected === undefined) return true;
  if (actual === null) return false;
  const list = Array.isArray(expected) ? expected : [expected];
  if (list.length === 0) return true;
  return list.some((pattern) => matchPattern(pattern, actual));
}

function readDotPath(root: JsonValue, dotPath: string): JsonValue | undefined {
  const parts = dotPath.split('.').filter(Boolean);
  let current: JsonValue | undefined = root;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, JsonValue>)[part];
  }
  return current;
}

function isOperatorObject(pred: DataFieldPredicate): pred is DataFieldOperator {
  if (!pred || typeof pred !== 'object' || Array.isArray(pred)) return false;
  const keys = Object.keys(pred);
  return keys.length > 0 && keys.every((k) => k.startsWith('$'));
}

function deepJsonEqual(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function matchDataPredicate(actual: JsonValue | undefined, predicate: DataFieldPredicate): boolean {
  if (!isOperatorObject(predicate)) {
    if (Array.isArray(actual) && !Array.isArray(predicate)) {
      return actual.some((item) => deepJsonEqual(item, predicate));
    }
    return deepJsonEqual(actual, predicate);
  }

  if (predicate.$exists !== undefined) {
    const exists = actual !== undefined && actual !== null;
    if (exists !== predicate.$exists) return false;
  }
  if (predicate.$eq !== undefined && !deepJsonEqual(actual, predicate.$eq)) {
    return false;
  }
  if (predicate.$ne !== undefined && deepJsonEqual(actual, predicate.$ne)) {
    return false;
  }
  if (predicate.$in !== undefined) {
    if (Array.isArray(actual)) {
      if (!actual.some((v) => predicate.$in!.some((cand) => deepJsonEqual(v, cand)))) return false;
    } else if (!predicate.$in.some((cand) => deepJsonEqual(actual, cand))) {
      return false;
    }
  }
  if (predicate.$any !== undefined) {
    const arr = Array.isArray(actual) ? actual : actual !== undefined && actual !== null ? [actual] : [];
    if (!predicate.$any.some((cand) => arr.some((v) => deepJsonEqual(v, cand)))) {
      return false;
    }
  }
  if (predicate.$all !== undefined) {
    if (!Array.isArray(actual)) return false;
    if (!predicate.$all.every((cand) => actual.some((v) => deepJsonEqual(v, cand)))) {
      return false;
    }
  }
  if (
    predicate.$gt !== undefined ||
    predicate.$gte !== undefined ||
    predicate.$lt !== undefined ||
    predicate.$lte !== undefined
  ) {
    if (typeof actual !== 'number') return false;
    if (predicate.$gt !== undefined && !(actual > predicate.$gt)) return false;
    if (predicate.$gte !== undefined && !(actual >= predicate.$gte)) return false;
    if (predicate.$lt !== undefined && !(actual < predicate.$lt)) return false;
    if (predicate.$lte !== undefined && !(actual <= predicate.$lte)) return false;
  }
  return true;
}

export function matchEventFilter(filter: EventSubscriptionFilter, event: EventEnvelope): boolean {
  if (!matchStringOrList(filter.type, event.type)) return false;
  if (!matchStringOrList(filter.app, event.app)) return false;
  if (!matchStringOrList(filter.record, event.record)) return false;
  if (!matchStringOrList(filter.origin, event.origin)) return false;

  if (filter.data) {
    for (const [dotPath, predicate] of Object.entries(filter.data)) {
      const actual = readDotPath(event.data, dotPath);
      if (!matchDataPredicate(actual, predicate)) return false;
    }
  }
  return true;
}

/**
 * Extracts deterministic structural dependencies strictly from the outer fixed identity header
 * (`type`, `app`, `record`, `origin`). Conditions on `data.*` never create hard dependencies.
 */
export function extractSubscriptionDependencies(filter: EventSubscriptionFilter): ExtractedEventDependency[] {
  const deps = new Map<string, ExtractedEventDependency>();
  const add = (toKind: 'app' | 'record', toId: string, via: string) => {
    const clean = toId.trim();
    if (!clean || clean.includes('*')) return;
    const key = `${toKind}:${clean}`;
    if (!deps.has(key)) {
      deps.set(key, { toKind, toId: clean, via });
    }
  };

  const types = filter.type ? (Array.isArray(filter.type) ? filter.type : [filter.type]) : [];
  for (const t of types) {
    if (t === '*') continue;
    const dot = t.indexOf('.');
    if (dot > 0) {
      const prefixApp = t.slice(0, dot);
      if (!prefixApp.includes('*')) {
        add('app', prefixApp, `pubsub.type:${t}`);
      }
    }
  }

  const apps = filter.app ? (Array.isArray(filter.app) ? filter.app : [filter.app]) : [];
  for (const a of apps) {
    add('app', a, `pubsub.app:${a}`);
  }

  const records = filter.record ? (Array.isArray(filter.record) ? filter.record : [filter.record]) : [];
  for (const r of records) {
    parseRecordId(r);
    add('record', r, `pubsub.record:${r}`);
  }

  const origins = filter.origin ? (Array.isArray(filter.origin) ? filter.origin : [filter.origin]) : [];
  for (const o of origins) {
    parseRecordId(o);
    add('record', o, `pubsub.origin:${o}`);
  }

  return [...deps.values()];
}

type SubscriberLane = {
  id: number;
  subscriberId?: string;
  filter: EventSubscriptionFilter;
  handler: EventHandler;
  concurrency: number;
  bufferSize: number;
  nonBlockingStream: boolean;
  active: number;
  droppedCount: number;
  buffer: EventEnvelope[];
  draining: boolean;
  idleResolvers: Array<() => void>;
};

export function createEventBus(maxHistory = 300) {
  let nextLaneId = 1;
  const lanes = new Map<number, SubscriberLane>();
  const history: EventEnvelope[] = [];

  function pumpLane(lane: SubscriberLane) {
    while (!lane.draining && lane.active < lane.concurrency && lane.buffer.length > 0) {
      const ev = lane.buffer.shift()!;
      lane.active += 1;
      Promise.resolve()
        .then(() => lane.handler(ev))
        .catch((error) => {
          console.error(
            `[event-bus] subscriber "${lane.subscriberId ?? lane.id}" error on "${ev.type}":`,
            error instanceof Error ? error.message : String(error),
          );
        })
        .finally(() => {
          lane.active -= 1;
          if (!lane.draining && lane.buffer.length > 0) {
            pumpLane(lane);
          } else if (lane.active === 0 && lane.idleResolvers.length > 0) {
            const resolvers = lane.idleResolvers.splice(0, lane.idleResolvers.length);
            for (const r of resolvers) r();
          }
        });
    }
  }

  function dispatchToLane(lane: SubscriberLane, event: EventEnvelope) {
    if (lane.draining) return;

    // Prevent runtime self-reentry loops across Pub/Sub chains
    if (lane.subscriberId) {
      if (event.trace.includes(lane.subscriberId)) {
        console.warn(
          `[event-bus] loop guard blocked re-entry into "${lane.subscriberId}" on event "${event.type}" (trace: ${event.trace.join(' -> ')})`,
        );
        return;
      }
      if (event.trace.length >= MAX_TRACE_HOPS) {
        console.warn(
          `[event-bus] max trace hops (${MAX_TRACE_HOPS}) exceeded before "${lane.subscriberId}" on "${event.type}"`,
        );
        return;
      }
    }

    if (lane.nonBlockingStream) {
      Promise.resolve()
        .then(() => lane.handler(event))
        .catch(() => {});
      return;
    }

    if (lane.active < lane.concurrency && lane.buffer.length === 0) {
      lane.buffer.push(event);
      pumpLane(lane);
      return;
    }

    if (lane.buffer.length >= lane.bufferSize) {
      lane.droppedCount += 1;
      console.warn(
        `[event-bus] subscriber "${lane.subscriberId ?? lane.id}" buffer full (${lane.bufferSize}), dropping oldest buffered event.`,
      );
      lane.buffer.shift();
    }
    lane.buffer.push(event);
    pumpLane(lane);
  }

  return {
    publish(type: string, data: JsonValue, options: PublishOptions): EventEnvelope {
      const dot = type.indexOf('.');
      if (dot <= 0 || dot === type.length - 1) {
        throw Object.assign(
          new Error(`事件类型 "${type}" 必须采用 "<app>.<event>" 格式。`),
          { code: 'EVENT_TYPE_INVALID' },
        );
      }
      const id = uuidv7();
      const time = new Date().toISOString();
      const record = options.record ?? null;
      const parent = options.parentEvent ?? null;
      const origin =
        options.origin !== undefined
          ? options.origin
          : parent
            ? (parent.origin ?? parent.record)
            : record;

      const hopLabel = options.traceNode ?? record ?? `app:${options.app}`;
      const baseTrace = parent?.trace?.length
        ? [...parent.trace]
        : [`trace:${id}`];
      if (baseTrace[baseTrace.length - 1] !== hopLabel) {
        baseTrace.push(hopLabel);
      }

      const envelope: EventEnvelope = {
        id,
        time,
        type,
        app: options.app,
        record,
        origin: origin ?? null,
        trace: baseTrace,
        data: data ?? null,
      };

      history.push(envelope);
      if (history.length > maxHistory) {
        history.shift();
      }

      for (const lane of lanes.values()) {
        if (!matchEventFilter(lane.filter, envelope)) continue;
        dispatchToLane(lane, envelope);
      }

      return envelope;
    },

    subscribe(
      filterOrPattern: EventSubscriptionFilter | string,
      handler: EventHandler,
      options?: SubscribeOptions,
    ): () => void {
      const filter: EventSubscriptionFilter =
        typeof filterOrPattern === 'string'
          ? { type: filterOrPattern }
          : filterOrPattern;
      const id = nextLaneId++;
      const lane: SubscriberLane = {
        id,
        subscriberId: options?.subscriberId,
        filter,
        handler,
        concurrency: Math.max(1, Math.min(options?.concurrency ?? DEFAULT_SUBSCRIBER_CONCURRENCY, 512)),
        bufferSize: Math.max(16, Math.min(options?.bufferSize ?? DEFAULT_SUBSCRIBER_BUFFER_SIZE, 100_000)),
        nonBlockingStream: Boolean(options?.nonBlockingStream),
        active: 0,
        droppedCount: 0,
        buffer: [],
        draining: false,
        idleResolvers: [],
      };
      lanes.set(id, lane);
      return () => {
        lane.draining = true;
        lane.buffer.length = 0;
        lanes.delete(id);
      };
    },

    recent(typePrefix?: string, limit = 50): EventEnvelope[] {
      const matched = typePrefix
        ? history.filter((e) => matchPattern(typePrefix.endsWith('*') ? typePrefix : `${typePrefix}*`, e.type))
        : history;
      return matched.slice(-Math.max(1, Math.min(limit, maxHistory)));
    },

    subscriptions(): Array<{
      subscriberId: string;
      filter: EventSubscriptionFilter;
      concurrency: number;
      bufferSize: number;
      active: number;
      buffered: number;
      droppedCount: number;
    }> {
      return [...lanes.values()].map((l) => ({
        subscriberId: l.subscriberId ?? `sub:${l.id}`,
        filter: l.filter,
        concurrency: l.concurrency,
        bufferSize: l.bufferSize,
        active: l.active,
        buffered: l.buffer.length,
        droppedCount: l.droppedCount,
      }));
    },

    async drain(timeoutMs = 5000): Promise<void> {
      const waiters: Promise<void>[] = [];
      for (const lane of lanes.values()) {
        lane.draining = true;
        lane.buffer.length = 0;
        if (lane.active > 0) {
          waiters.push(
            new Promise<void>((resolve) => {
              lane.idleResolvers.push(resolve);
            }),
          );
        }
      }
      if (!waiters.length) return;
      await Promise.race([
        Promise.all(waiters).then(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, timeoutMs);
          t.unref?.();
        }),
      ]);
    },

    clear() {
      for (const lane of lanes.values()) {
        lane.draining = true;
        lane.buffer.length = 0;
      }
      lanes.clear();
      history.length = 0;
    },
  };
}

export type EventBus = ReturnType<typeof createEventBus>;
