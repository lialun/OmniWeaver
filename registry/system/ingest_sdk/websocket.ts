import * as undici from 'undici';
import type { Json, AppContext } from '@omniweaver/sdk';
import type { StreamSnapshot, WebSocketMessageHelpers, WebSocketStreamOptions } from './types.ts';

type UndiciWebSocketLike = {
  readonly OPEN: number;
  readonly CONNECTING: number;
  readonly readyState: number;
  binaryType: string;
  send(data: Uint8Array | string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: 'error', listener: (ev: unknown) => void): void;
  addEventListener(type: 'close', listener: (ev: { code?: number; reason?: string }) => void): void;
};

type UndiciWebSocketCtor = new (url: string, options?: Record<string, unknown>) => UndiciWebSocketLike;

const UndiciWebSocket = (undici as unknown as { WebSocket: UndiciWebSocketCtor }).WebSocket;
const { ProxyAgent } = undici;

function abortableSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(!signal.aborted);
    }, Math.max(0, ms));
  });
}

export async function runWebSocketStream(
  ctx: AppContext,
  options: WebSocketStreamOptions,
): Promise<void> {
  const heartbeatIntervalSec = options.heartbeatIntervalSeconds ?? 30;
  const heartbeatTimeoutSec = options.heartbeatTimeoutSeconds ?? 10;
  const protocolErrorThreshold = options.protocolErrorThreshold ?? 20;
  const initialDelaySec = Math.max(0.2, options.reconnect?.initialDelaySeconds ?? 1);
  const maxDelaySec = Math.max(initialDelaySec, options.reconnect?.maxDelaySeconds ?? 60);
  const backoffFactor = Math.max(1.1, options.reconnect?.backoffFactor ?? 2.0);

  let currentDelaySec = initialDelaySec;
  let lastMessageMs: number | null = null;

  const snapshot: StreamSnapshot = {
    connected: false,
    everConnected: false,
    messageCount: 0,
    emittedCount: 0,
    heartbeatCount: 0,
    errorCount: 0,
    protocolErrorCount: 0,
    consecutiveProtocolErrors: 0,
    consecutiveFailures: 0,
    totalReconnects: 0,
    lastMessageAt: null,
    lastError: null,
    detail: '正在建立实时连接…',
    extra: {},
  };

  const notify = () => {
    try {
      options.onStatusChange?.({ ...snapshot, extra: { ...snapshot.extra } });
    } catch {
      // ignore listener errors
    }
  };

  while (!options.signal.aborted) {
    let ws: UndiciWebSocketLike | null = null;
    let hbTimer: ReturnType<typeof setInterval> | null = null;

    const cleanupSocket = () => {
      if (hbTimer) {
        clearInterval(hbTimer);
        hbTimer = null;
      }
      if (ws) {
        const ref = ws;
        ws = null;
        try {
          if (ref.readyState === ref.OPEN || ref.readyState === ref.CONNECTING) {
            ref.close(1000);
          }
        } catch {
          // ignore close error
        }
      }
      snapshot.connected = false;
    };

    try {
      const targetUrl = options.getUrl ? await options.getUrl() : (options.url ?? '');
      if (!targetUrl) throw new Error('WebSocket URL is empty');
      const headers = options.getHeaders ? await options.getHeaders() : (options.headers ?? {});
      const wsInit: Record<string, unknown> = { headers };
      if (options.useProxy && ctx.proxyUrl) {
        wsInit.dispatcher = new ProxyAgent(ctx.proxyUrl);
      }

      await new Promise<void>((resolveConn, rejectConn) => {
        if (options.signal.aborted) {
          resolveConn();
          return;
        }
        let settled = false;
        const finishErr = (err: unknown) => {
          if (settled) return;
          settled = true;
          options.signal.removeEventListener('abort', onAbort);
          rejectConn(err instanceof Error ? err : new Error(String(err)));
        };
        const finishOk = () => {
          if (settled) return;
          settled = true;
          options.signal.removeEventListener('abort', onAbort);
          resolveConn();
        };
        const onAbort = () => {
          cleanupSocket();
          finishOk();
        };
        options.signal.addEventListener('abort', onAbort, { once: true });

        ws = new UndiciWebSocket(targetUrl, wsInit);
        ws.binaryType = 'arraybuffer';

        const helpers: WebSocketMessageHelpers = {
          send(payload: Uint8Array | string) {
            if (!ws || ws.readyState !== ws.OPEN) return;
            ws.send(payload);
          },
          recordProtocolError(reason: string, err: unknown): boolean {
            const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
            snapshot.errorCount += 1;
            snapshot.protocolErrorCount += 1;
            snapshot.consecutiveProtocolErrors += 1;
            snapshot.lastError = `${reason}: ${msg}`;
            ctx.log(`[websocket][${options.name}] protocol_error reason=${reason} consecutive=${snapshot.consecutiveProtocolErrors} error=${snapshot.lastError}`);
            notify();
            return snapshot.consecutiveProtocolErrors >= protocolErrorThreshold;
          },
          resetProtocolErrors() {
            snapshot.consecutiveProtocolErrors = 0;
          },
          markHeartbeat() {
            snapshot.heartbeatCount += 1;
          },
          setExtra(extra: Record<string, Json>) {
            snapshot.extra = { ...snapshot.extra, ...extra };
            notify();
          },
          getSnapshot() {
            return { ...snapshot, extra: { ...snapshot.extra } };
          },
        };

        let msgChain = Promise.resolve();

        ws.addEventListener('open', () => {
          snapshot.connected = true;
          snapshot.everConnected = true;
          snapshot.lastError = null;
          snapshot.consecutiveProtocolErrors = 0;
          snapshot.consecutiveFailures = 0;
          currentDelaySec = initialDelaySec;
          lastMessageMs = Date.now();
          snapshot.detail = '实时流已连接';
          ctx.log(`[websocket][${options.name}] connected url=${targetUrl}`);
          notify();

          msgChain = msgChain.then(async () => {
            await options.afterConnect?.(helpers);
          }).catch((err) => finishErr(err));

          if (heartbeatIntervalSec > 0) {
            hbTimer = setInterval(() => {
              if (options.signal.aborted) return;
              void Promise.resolve(options.sendHeartbeat?.(helpers)).catch((err) => finishErr(err));
              if (lastMessageMs !== null) {
                const elapsedSec = (Date.now() - lastMessageMs) / 1000;
                if (elapsedSec > heartbeatIntervalSec + heartbeatTimeoutSec) {
                  finishErr(new Error(`heartbeat timeout: ${Math.round(elapsedSec)}s without incoming messages`));
                }
              }
            }, heartbeatIntervalSec * 1000);
          }
        });

        ws.addEventListener('message', (ev) => {
          lastMessageMs = Date.now();
          snapshot.messageCount += 1;
          snapshot.lastMessageAt = new Date(lastMessageMs).toISOString();
          const raw = ev.data;
          msgChain = msgChain.then(async () => {
            if (options.signal.aborted) return;
            let frame: Uint8Array | string;
            if (typeof raw === 'string') {
              frame = raw;
            } else if (raw instanceof ArrayBuffer) {
              frame = new Uint8Array(raw);
            } else if (ArrayBuffer.isView(raw)) {
              frame = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
            } else if (raw && typeof (raw as Blob).arrayBuffer === 'function') {
              frame = new Uint8Array(await (raw as Blob).arrayBuffer());
            } else {
              frame = String(raw ?? '');
            }
            await options.onMessage(frame, helpers);
          }).catch((err) => finishErr(err));
        });

        ws.addEventListener('error', (ev) => {
          if (options.signal.aborted) return;
          const anyEv = ev as unknown as { error?: unknown; message?: string };
          const detail = anyEv.error instanceof Error
            ? anyEv.error.message
            : (anyEv.message || 'WebSocket connection error');
          finishErr(new Error(detail));
        });

        ws.addEventListener('close', (ev) => {
          if (options.signal.aborted) {
            finishOk();
            return;
          }
          finishErr(new Error(`WebSocket closed (code=${ev.code || 0}${ev.reason ? ', reason=' + ev.reason : ''})`));
        });
      });
    } catch (err) {
      cleanupSocket();
      if (options.signal.aborted) break;
      const errMsg = err instanceof Error ? err.message : String(err);
      snapshot.connected = false;
      snapshot.errorCount += 1;
      snapshot.consecutiveFailures += 1;
      snapshot.totalReconnects += 1;
      snapshot.lastError = errMsg;
      const waitSec = currentDelaySec;
      currentDelaySec = Math.min(maxDelaySec, currentDelaySec * backoffFactor);
      snapshot.detail = `连接断开，${waitSec.toFixed(0)}秒后重连（${errMsg.slice(0, 80)}）`;
      ctx.log(`[websocket][${options.name}] reconnect consecutive=${snapshot.consecutiveFailures} delay=${waitSec}s error=${errMsg}`);
      notify();
      const keepGoing = await abortableSleep(waitSec * 1000, options.signal);
      if (!keepGoing) break;
    } finally {
      cleanupSocket();
    }
  }

  snapshot.connected = false;
  snapshot.detail = '实时流已停止';
  notify();
}
