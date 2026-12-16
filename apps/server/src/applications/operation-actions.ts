import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { Applications } from './catalog.ts';
import type { OmniToolRegistry } from '../ai/tools/index.ts';

const runInput = z.strictObject({
  release: z.string().min(1).max(300),
  input: z.record(z.string(), z.unknown()),
});

// Deliberately narrow: the browser never gets an arbitrary registry dispatcher.
export function readAction(
  apps: Applications,
  registry: OmniToolRegistry,
  name: string,
) {
  const snapshot = apps.operations();
  const active = snapshot.entries.get(name);
  if (
    !active ||
    !['compute', 'project'].includes(active.operation.handler.kind)
  )
    throw new CollectionError('APPLICATION_DISABLED');
  const { operation, release } = active;
  const target = operation.entry?.target;
  const describe = () => {
    const tool = registry
      .definitions([name])
      .find((tool) => tool.name === name);
    if (!tool) throw new CollectionError('APPLICATION_DISABLED');
    return {
      name,
      release,
      target,
      title: operation.title,
      englishTitle: operation.entry?.englishTitle,
      description: tool.description,
      inputSchema: tool.inputSchema,
    };
  };
  const run = async (raw: unknown, signal?: AbortSignal) => {
    const value = runInput.safeParse(raw);
    if (!value.success) throw new CollectionError('INVALID_ARGUMENT');
    const { input } = value.data;
    const current = () => apps.operations().entries.get(name) === active;
    if (value.data.release !== release || !current())
      throw new CollectionError('APPLICATION_CONFLICT');
    if (target === 'source' && !z.uuid().safeParse(input.sourceId).success)
      throw new CollectionError('INVALID_ARGUMENT');
    signal?.throwIfAborted();
    const result = await registry.invoke(name, input, { signal });
    if (!current()) throw new CollectionError('APPLICATION_CONFLICT');
    return result;
  };
  return { describe, run };
}
