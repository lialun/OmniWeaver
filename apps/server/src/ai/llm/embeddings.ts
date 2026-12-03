import { createHash, randomUUID } from 'node:crypto';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import { modelEndpointBase, modelRequestHeaders } from './provider.ts';
import type { LlmSettings } from './settings.ts';
import { modelFetch } from './transport.ts';

export const embeddingVector = z.array(z.number().min(-1e6).max(1e6)).min(1).max(4096)
  .refine((values) => values.some((value) => value !== 0));
export const embeddingSpace = z.string().regex(/^[0-9a-f]{64}$/);
export const embeddingInput = z.strictObject({
  profileId: z.uuid(),
  model: z.string().trim().min(1).max(200),
  text: z.string().trim().min(1).max(12_000),
});

export async function createEmbedding(
  settings: LlmSettings,
  { profileId, model, text }: z.output<typeof embeddingInput>,
  signal?: AbortSignal,
) {
  const connection = await settings.getPrivate(profileId);
  if (!connection.enabled || !connection.endpoint)
    throw new CollectionError('LLM_NOT_CONFIGURED', '请先配置并启用向量模型使用的连接。');
  const operationId = randomUUID();
  const baseURL = modelEndpointBase(connection.endpoint);
  const modelConnection = { ...connection, model };
  const provider = createOpenAICompatible({
    name: 'omniweaver',
    baseURL,
    headers: modelRequestHeaders(modelConnection, operationId),
    ...(connection.apiKey ? { apiKey: connection.apiKey } : {}),
    fetch: modelFetch({ ...modelConnection, protocol: 'embeddings' }),
  });
  const timeout = AbortSignal.timeout(connection.timeoutSeconds * 1000);
  let result;
  try {
    result = await provider.embeddingModel(model).doEmbed({
      values: [text],
      abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    signal?.throwIfAborted();
    throw new CollectionError('EMBEDDING_REQUEST_FAILED', '向量模型调用失败，请检查连接、模型与额度。');
  }
  const vector = embeddingVector.safeParse(result.embeddings[0]);
  if (result.embeddings.length !== 1 || !vector.success)
    throw new CollectionError('EMBEDDING_OUTPUT_INVALID', '向量模型返回了无效向量。');
  const space = createHash('sha256')
    .update(JSON.stringify([profileId, baseURL, model, vector.data.length]))
    .digest('hex');
  return { space, vector: vector.data };
}
