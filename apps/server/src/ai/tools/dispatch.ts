import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';

// Both transports call the selected registry entry with the original client
// identity, cancellation and validation. The dispatcher has no grants itself.
export const discoveryTools = [
  'platform_tools_find',
  'platform_tool_describe',
  'platform_resources_read',
  'skills_list',
  'skills_read',
] as const;
export const dispatchName = 'platform_tool_call';
export const dispatchDescription =
  'Invoke any registered platform operation by exact name and input. Use platform_tools_find, then platform_tool_describe to check arguments, side effects and guidance. May write or delete data. Do not pass credentials in conversational text.';
export const dispatchSchema = z.strictObject({
  name: z.string().min(1).max(128),
  input: z.record(z.string(), z.unknown()),
});
export function dispatchTarget(input: unknown) {
  const parsed = dispatchSchema.safeParse(input);
  if (!parsed.success)
    throw new CollectionError('INVALID_ARGUMENT', '请提供工具名称和参数对象。');
  if (parsed.data.name === dispatchName)
    throw new CollectionError('TOOL_NOT_ALLOWED');
  return parsed.data;
}
