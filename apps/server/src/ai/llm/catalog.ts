import { CollectionError } from '@omniweaver/collector-engine';
import { randomUUID } from 'node:crypto';
import { modelEndpointBase, modelRequestHeaders } from './provider.ts';
import { modelFetch } from './transport.ts';
import type { LlmSettingsPrivate } from './settings.ts';

const MAX_CATALOG_BYTES = 2 * 1024 * 1024;

export async function discoverModels(
  connection: LlmSettingsPrivate,
  caller?: AbortSignal,
): Promise<{ models: string[] }> {
  if (!connection.endpoint)
    throw new CollectionError('LLM_NOT_CONFIGURED', '请先填写连接地址。');
  const headers = new Headers(
    modelRequestHeaders({ ...connection, model: '' }, randomUUID()),
  );
  headers.set('accept', 'application/json');
  if (connection.apiKey)
    headers.set('authorization', `Bearer ${connection.apiKey}`);
  let response: Response;
  const signal = AbortSignal.any([
    AbortSignal.timeout(8_000),
    ...(caller ? [caller] : []),
  ]);
  try {
    response = await modelFetch(connection)(
      `${modelEndpointBase(connection.endpoint)}/models`,
      {
        method: 'GET',
        headers,
        signal,
        redirect: 'error',
      },
    );
  } catch (error) {
    if (error instanceof CollectionError) throw error;
    throw new CollectionError('LLM_MODELS_UNREACHABLE');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const code =
      response.status === 401 || response.status === 403
        ? 'LLM_MODELS_AUTH'
        : response.status === 404 || response.status === 405
          ? 'LLM_MODELS_UNSUPPORTED'
          : 'LLM_MODELS_FAILED';
    throw new CollectionError(code);
  }
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        length += chunk.byteLength;
        if (length > MAX_CATALOG_BYTES)
          throw new CollectionError('LLM_MODELS_TOO_LARGE');
        chunks.push(chunk);
      }
    }
    const result = JSON.parse(
      Buffer.concat(chunks, length).toString('utf8'),
    ) as { data?: unknown };
    if (!Array.isArray(result?.data))
      throw new CollectionError('LLM_MODELS_UNSUPPORTED');
    const models = new Set<string>();
    for (const entry of result.data as Array<{ id?: unknown } | null>) {
      const id = entry?.id;
      if (
        typeof id === 'string' &&
        id.length > 0 &&
        id.length <= 200 &&
        id === id.trim() &&
        !/[\u0000-\u001f]/.test(id)
      )
        models.add(id);
    }
    return { models: [...models].sort((a, b) => a.localeCompare(b)) };
  } catch (error) {
    if (error instanceof CollectionError) throw error;
    throw new CollectionError(
      signal.aborted ? 'LLM_MODELS_UNREACHABLE' : 'LLM_MODELS_UNSUPPORTED',
    );
  }
}
