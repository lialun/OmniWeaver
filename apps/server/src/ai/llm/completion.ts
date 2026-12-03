/** Safe protocol-neutral completion metadata; never retain provider free text. */
export type LlmFinishReason =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'content_filter'
  | 'error'
  | 'interrupted'
  | 'other';

export function completionReason(value: unknown): LlmFinishReason | undefined {
  const reason =
    value && typeof value === 'object' && 'unified' in value
      ? value.unified
      : value;
  switch (reason) {
    case 'tool-calls':
      return 'tool_calls';
    case 'content-filter':
      return 'content_filter';
    case 'stop':
    case 'length':
    case 'tool_calls':
    case 'content_filter':
    case 'error':
    case 'interrupted':
    case 'other':
      return reason;
    default:
      return undefined;
  }
}
