import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import { modelEndpointBase, modelRequestHeaders } from './provider.ts';
import { modelFetch, limitModelResponse } from './transport.ts';
import type { LlmSettingsPrivate } from './settings.ts';

export const embeddingAssignment = z.strictObject({
  profileId: z.uuid().toLowerCase(),
  model: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\u0000-\u001f]+$/),
  dimensions: z.number().int().min(1).max(4096),
  // Model names may point at mutable weights. The owner can fence a new
  // embedding space even when its URL, model and dimensions do not change.
  version: z.string().trim().min(1).max(160),
});
export type EmbeddingAssignment = z.infer<typeof embeddingAssignment>;
const digest = (text: string) =>
  createHash('sha256').update(text).digest('hex');
export const assignedEmbeddingText = z.string().trim().min(1).max(32000);
export const assignedEmbeddingResult = z.object({
  embeddingSpace: z.string().regex(/^[a-f0-9]{64}$/),
  inputHash: z.string().regex(/^[a-f0-9]{64}$/),
  embedding: z.array(z.number().min(-1e6).max(1e6)).min(1).max(4096),
});
export function embeddingIdentity(
  connection: LlmSettingsPrivate,
  assignment: EmbeddingAssignment,
) {
  const { model, dimensions } = assignment;
  const embeddingSpace = digest(
    JSON.stringify([
      'model-embedding-v1',
      assignment.profileId,
      connection.endpoint,
      model,
      dimensions,
      assignment.version,
      connection.protocol,
      connection.modelAdapter?.revision,
    ]),
  );
  return { embeddingSpace, model, dimensions, maxInputCharacters: 32000 };
}
export async function assignedEmbedding(
  connection: LlmSettingsPrivate,
  assignment: EmbeddingAssignment,
  text: string,
  signal?: AbortSignal,
) {
  text = assignedEmbeddingText.parse(text);
  const { embeddingSpace, model, dimensions } = embeddingIdentity(
    connection,
    assignment,
  );
  const combined = AbortSignal.any([
    AbortSignal.timeout(connection.timeoutSeconds * 1000),
    ...(signal ? [signal] : []),
  ]);
  const headers = new Headers(modelRequestHeaders(connection, randomUUID()));
  headers.set('content-type', 'application/json');
  if (connection.apiKey)
    headers.set('authorization', 'Bearer ' + connection.apiKey);
  try {
    combined.throwIfAborted();
    const response = await modelFetch(connection)(
      modelEndpointBase(connection.endpoint) + '/embeddings',
      {
        method: 'POST',
        headers,
        signal: combined,
        body: JSON.stringify({ model, input: text, encoding_format: 'float' }),
      },
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new CollectionError('EMBEDDING_UNAVAILABLE');
    }
    const body = await limitModelResponse(response, 512 * 1024).json();
    const parsed = z
      .strictObject({
        embedding: assignedEmbeddingResult.shape.embedding.length(dimensions),
      })
      .safeParse({
        embedding:
          Array.isArray(body?.data) && body.data.length === 1
            ? body.data[0]?.embedding
            : undefined,
      });
    if (!parsed.success || !parsed.data.embedding.some((value) => value !== 0))
      throw new CollectionError(
        'EMBEDDING_VECTOR_INVALID',
        '向量长度、数值或模型与当前配置不匹配。',
      );
    return {
      embeddingSpace,
      inputHash: digest(embeddingSpace + '\n' + text),
      embedding: parsed.data.embedding,
    };
  } catch (error) {
    if (signal?.aborted) throw new CollectionError('EXECUTION_CANCELLED');
    if (error instanceof CollectionError) throw error;
    throw new CollectionError(
      'EMBEDDING_UNAVAILABLE',
      '无法读取当前向量模型的结果。',
    );
  }
}
