import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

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
 * Stateless cryptographic state-fingerprint confirmation guard for two-step destructive operations.
 * Tokens never expire by wall-clock time and survive server restarts, invalidating strictly when
 * the target resource or its dependency state actually changes after preview.
 */
export class ConfirmationTokenStore {
  private readonly secret: string;

  constructor(secret = 'omniweaver-stateless-confirm-key') {
    this.secret = String(secret || 'omniweaver-stateless-confirm-key');
  }

  private computeTags(targetKey: string, statePayload: unknown): { targetTag: string; stateTag: string } {
    const targetTag = createHmac('sha256', this.secret)
      .update(`target:${targetKey}`)
      .digest('hex')
      .slice(0, 16);
    const stateTag = createHmac('sha256', this.secret)
      .update(`state:${targetKey}\0${JSON.stringify(statePayload)}`)
      .digest('hex')
      .slice(0, 32);
    return { targetTag, stateTag };
  }

  private safeHexEq(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  }

  issue(targetKey: string, statePayload: unknown): string {
    const { targetTag, stateTag } = this.computeTags(targetKey, statePayload);
    return `cfm_${targetTag}_${stateTag}`;
  }

  consume(token: string | undefined, targetKey: string, currentStatePayload: unknown): void {
    if (!token || typeof token !== 'string') {
      throw Object.assign(
        new Error('执行删除/卸载前必须先调用预览接口获取影响清单与确认凭证（confirmToken）。'),
        { code: 'CONFIRM_TOKEN_REQUIRED' },
      );
    }
    const match = /^cfm_([0-9a-f]{16})_([0-9a-f]{32})$/.exec(token.trim());
    const { targetTag, stateTag } = this.computeTags(targetKey, currentStatePayload);
    if (!match || !this.safeHexEq(match[1]!, targetTag)) {
      throw Object.assign(
        new Error('确认凭证无效，请先执行删除预览并向用户确认。'),
        { code: 'CONFIRM_TOKEN_INVALID' },
      );
    }
    if (!this.safeHexEq(match[2]!, stateTag)) {
      throw Object.assign(
        new Error('预览之后目标资源或关联引用状态已发生变化，请确认最新状态后再试。'),
        { code: 'CONFIRM_STATE_CHANGED' },
      );
    }
  }
}
