export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface PreparedCode {
  code: string;
  hash: string;
  dependencies?: Record<string, string>;
}
export interface CompileContract {
  /** Virtual module name used by the guest's type-only imports. */
  moduleName: string;
  /** Trusted declarations supplied by the caller, never by guest code. */
  declarations: string;
  entryCheck: string;
}
/** Compiler-produced diagnostics; distinct from arbitrary execution exceptions. */
export class CompilationError extends Error {
  override name = 'CompilationError';
}
/** Bounds for fixed trusted compilation, separate from guest execution. */
export const compilerLimits = Object.freeze({
  timeoutMs: 30_000,
  maxConcurrent: process.env.LOW_MEMORY_MODE === 'true' ? 1 : 2,
  maxInFlight: 128,
  maxOldGenerationSizeMb: 256,
  maxYoungGenerationSizeMb: 16,
  stackSizeMb: 4,
} as const);
/** Guest diagnostics or deliberately sanitized runtime failures; safe to publish.
 * Never wrap an arbitrary host exception's message in this class.
 */
export class ExecutionError extends Error {}
export interface RuntimeLimits {
  timeoutMs: number;
  memoryBytes: number;
  maxCalls: number;
  maxMessageChars: number;
  cpuCount: number;
  pids: number;
  diskBytes: number;
  maxNetworkBytes: number;
}
export const defaultLimits: RuntimeLimits = {
  timeoutMs: 60_000,
  memoryBytes: 256 * 1024 * 1024,
  maxCalls: 200,
  maxMessageChars: 8 * 1024 * 1024,
  cpuCount: 1,
  pids: 64,
  diskBytes: 128 * 1024 * 1024,
  maxNetworkBytes: 128 * 1024 * 1024,
};
export type Capability = (
  args: JsonValue[],
  signal: AbortSignal,
) => Promise<JsonValue>;
/** Only this explicitly marked error is safe to send to the guest. */
export class CapabilityError extends Error {}
/** Trusted host transitions; no guest input, command output or filesystem paths. */
export type ExecutionPhase =
  'capacity' | 'image' | 'control' | 'artifact' | 'workspace' | 'execute' | 'cleanup';
export interface ExecuteOptions {
  prepared: PreparedCode;
  /** Opaque persistent directory identity; omission gives a disposable workspace. */
  workspaceId?: string;
  /** Host policy resolves and pins the actual address. No connector means no network. */
  connect?: (
    hostname: string,
    port: number,
    signal: AbortSignal,
  ) => Promise<import('node:stream').Duplex>;
  input: JsonValue;
  /** Trusted factory expression: (input, call) => guest context. */
  contextFactory: string;
  capabilities: Record<string, Capability>;
  limits?: Partial<RuntimeLimits>;
  signal?: AbortSignal;
  /** Wait for a slot before entering the sandbox when the caller owns an abort deadline. */
  waitForCapacity?: boolean;
  /** Synchronous host observer. Diagnostic failure must not affect execution or cleanup. */
  onPhase?: (phase: ExecutionPhase) => void;
}
export interface WorkerInput {
  code: string;
  inputJson: string;
  contextFactory: string;
  capabilityNames: string[];
  deadline: number;
  limits: RuntimeLimits;
}
export type WorkerMessage =
  | { type: 'call'; id: number; name: string; argsJson: string }
  | { type: 'result'; json: string }
  | { type: 'error'; message: string };
export type HostMessage =
  | { type: 'resolve'; id: number; json: string }
  | { type: 'reject'; id: number; message: string };
