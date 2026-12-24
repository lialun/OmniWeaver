import { createHash, randomBytes } from 'node:crypto';

let lastTimestampMs = 0;
let monotonicSeq = 0;

/**
 * RFC 9562 time-ordered UUIDv7 generator (millisecond precision + 12-bit monotonic counter).
 */
export function uuidv7(): string {
  const now = Date.now();
  if (now === lastTimestampMs) {
    monotonicSeq = (monotonicSeq + 1) & 0x0fff;
    if (monotonicSeq === 0) {
      lastTimestampMs += 1;
    }
  } else if (now > lastTimestampMs) {
    lastTimestampMs = now;
    monotonicSeq = randomBytes(2).readUInt16BE(0) & 0x0fff;
  } else {
    monotonicSeq = (monotonicSeq + 1) & 0x0fff;
    if (monotonicSeq === 0) {
      lastTimestampMs += 1;
    }
  }

  const ts = BigInt(lastTimestampMs);
  const buf = randomBytes(16);
  buf[0] = Number((ts >> 40n) & 0xffn);
  buf[1] = Number((ts >> 32n) & 0xffn);
  buf[2] = Number((ts >> 24n) & 0xffn);
  buf[3] = Number((ts >> 16n) & 0xffn);
  buf[4] = Number((ts >> 8n) & 0xffn);
  buf[5] = Number(ts & 0xffn);

  buf[6] = 0x70 | ((monotonicSeq >> 8) & 0x0f);
  buf[7] = monotonicSeq & 0xff;
  buf[8] = (buf[8] & 0x3f) | 0x80;

  const hex = buf.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type ParsedRecordId = {
  id: string;
  app: string;
  type: string;
  key: string;
};

export function formatRecordId(hostApp: string, recordType: string, recordKey: string): string {
  const a = hostApp.trim();
  const t = recordType.trim();
  const k = recordKey.trim();
  if (!a || !t || !k || a.includes(':') || t.includes(':')) {
    throw Object.assign(
      new Error(`无效的配置记录标识参数: app="${a}", type="${t}", key="${k}"`),
      { code: 'RECORD_ID_INVALID' },
    );
  }
  return `${a}:${t}:${k}`;
}

export function parseRecordId(recordId: string): ParsedRecordId {
  const first = recordId.indexOf(':');
  const second = first > 0 ? recordId.indexOf(':', first + 1) : -1;
  if (first <= 0 || second <= first + 1 || second >= recordId.length - 1) {
    throw Object.assign(
      new Error(`无效的配置记录 ID "${recordId}"（标准格式为 app:type:key）`),
      { code: 'RECORD_ID_INVALID' },
    );
  }
  const app = recordId.slice(0, first);
  const type = recordId.slice(first + 1, second);
  const key = recordId.slice(second + 1);
  return { id: recordId, app, type, key };
}

export type RecordHandle<
  TApp extends string = string,
  TType extends string = string,
  TKey extends string = string,
> = Readonly<{
  __omniRecord: true;
  id: string;
  app: TApp;
  type: TType;
  key: TKey;
}>;

export function createRecordHandle<
  TApp extends string = string,
  TType extends string = string,
  TKey extends string = string,
>(app: TApp, type: TType, key: TKey): RecordHandle<TApp, TType, TKey> {
  return Object.freeze({
    __omniRecord: true as const,
    id: formatRecordId(app, type, key),
    app,
    type,
    key,
  });
}

export function isRecordHandle(value: unknown, expected?: { app?: string; type?: string }): value is RecordHandle {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.__omniRecord !== true) return false;
  if (typeof candidate.app !== 'string' || typeof candidate.type !== 'string' || typeof candidate.key !== 'string') {
    return false;
  }
  if (expected?.app && candidate.app !== expected.app) return false;
  if (expected?.type && candidate.type !== expected.type) return false;
  return candidate.id === `${candidate.app}:${candidate.type}:${candidate.key}`;
}

/**
 * Short-lived one-time confirmation token store for two-step destructive operations
 * (Impact Preview -> Confirm with fingerprint check).
 */
export class ConfirmationTokenStore {
  private readonly tokens = new Map<string, { targetKey: string; fingerprint: string; expiresAt: number }>();
  private readonly ttlMs: number;

  constructor(ttlMs = 10 * 60 * 1000) {
    this.ttlMs = ttlMs;
  }

  issue(targetKey: string, statePayload: unknown): string {
    this.prune();
    const fingerprint = createHash('sha256').update(JSON.stringify(statePayload)).digest('hex');
    const token = `cfm_${randomBytes(16).toString('hex')}`;
    this.tokens.set(token, {
      targetKey,
      fingerprint,
      expiresAt: Date.now() + this.ttlMs,
    });
    return token;
  }

  consume(token: string | undefined, targetKey: string, currentStatePayload: unknown): void {
    this.prune();
    if (!token || typeof token !== 'string') {
      throw Object.assign(
        new Error('执行删除/卸载前必须先调用预览接口获取影响清单与一次性确认令牌（confirmToken）。'),
        { code: 'CONFIRM_TOKEN_REQUIRED' },
      );
    }
    const entry = this.tokens.get(token);
    if (!entry || entry.targetKey !== targetKey) {
      throw Object.assign(
        new Error('确认令牌无效或已过期，请重新执行删除预览并向用户确认。'),
        { code: 'CONFIRM_TOKEN_INVALID' },
      );
    }
    this.tokens.delete(token);
    const nowFingerprint = createHash('sha256').update(JSON.stringify(currentStatePayload)).digest('hex');
    if (nowFingerprint !== entry.fingerprint) {
      throw Object.assign(
        new Error('预览之后目标资源或依赖状态已发生变化，原确认令牌已自动失效，请重新执行预览。'),
        { code: 'CONFIRM_STATE_CHANGED' },
      );
    }
  }

  private prune() {
    const now = Date.now();
    for (const [k, v] of this.tokens.entries()) {
      if (v.expiresAt <= now) this.tokens.delete(k);
    }
  }
}
