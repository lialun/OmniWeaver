import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import { limitModelResponse } from './transport.ts';

const dimensions = 512;
const maxResponseBytes = 64 * 1024;
const model = 'bge-small-zh-v1.5-q8-0';
const weights =
  '5a88d266870fbd27c6f329df60de80e2d4cf3bbd5e6f080bd5c1b2e5abb12039';
const embeddingSpace = createHash('sha256')
  .update(`${model}:${weights}:symmetric-plain-text:cls:${dimensions}`)
  .digest('hex');
export const localEmbeddingInput = z
  .object({
    text: z.string().trim().min(1).max(1000),
  })
  .strict();
const vector = z.array(z.number().finite()).length(dimensions);
export const localEmbeddingOutput = z.object({
  embeddingSpace: z.string().regex(/^[0-9a-f]{64}$/),
  embedding: vector,
  inputHash: z.string().regex(/^[0-9a-f]{64}$/),
});
const responseSchema = z.object({
  data: z.tuple([z.object({ embedding: vector })]),
});

export function createLocalEmbedding() {
  let pending = 0;
  let tail = Promise.resolve();
  const completed = new Map<string, number[]>();
  return {
    async info() {
      return { embeddingSpace, model, dimensions, maxInputCharacters: 1000 };
    },
    async embed(text: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      text = localEmbeddingInput.parse({ text }).text;
      const inputHash = createHash('sha256')
        .update(embeddingSpace + '\n' + text)
        .digest('hex');
      const cached = completed.get(inputHash);
      if (cached) {
        completed.delete(inputHash);
        completed.set(inputHash, cached);
        return { embeddingSpace, inputHash, embedding: [...cached] };
      }
      if (pending >= 16)
        throw new CollectionError(
          'EMBEDDING_BUSY',
          '本地向量服务队列已满，请稍后重试。',
        );
      const deadline = AbortSignal.timeout(15_000);
      const requestSignal = signal
        ? AbortSignal.any([deadline, signal])
        : deadline;
      pending++;
      const request = tail.then(async () => {
        try {
          requestSignal.throwIfAborted();
          const ready = completed.get(inputHash);
          if (ready)
            return { embeddingSpace, inputHash, embedding: [...ready] };
          const response = await fetch('http://embedding:8080/v1/embeddings', {
            method: 'POST',
            redirect: 'error',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model,
              input: text,
              encoding_format: 'float',
            }),
            signal: requestSignal,
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new CollectionError(
              response.status === 400
                ? 'EMBEDDING_INPUT_REJECTED'
                : 'EMBEDDING_UNAVAILABLE',
              response.status === 400
                ? '请提供较短的文章标题或摘要。'
                : '本地向量服务暂不可用。',
            );
          }
          const result = responseSchema.parse(
            await limitModelResponse(response, maxResponseBytes).json(),
          );
          const embedding = result.data[0].embedding;
          if (!embedding.some((value) => value !== 0))
            throw new Error('Invalid embedding');
          if (completed.size >= 128)
            completed.delete(completed.keys().next().value!);
          completed.set(inputHash, [...embedding]);
          return { embeddingSpace, inputHash, embedding };
        } catch (error) {
          signal?.throwIfAborted();
          if (
            error instanceof CollectionError &&
            error.code.startsWith('EMBEDDING_')
          )
            throw error;
          throw new CollectionError(
            'EMBEDDING_UNAVAILABLE',
            '本地向量服务暂不可用。',
          );
        } finally {
          pending--;
        }
      });
      tail = request.then(
        () => {},
        () => {},
      );
      return request;
    },
  };
}

export type LocalEmbedding = ReturnType<typeof createLocalEmbedding>;
