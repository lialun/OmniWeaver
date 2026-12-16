import { CollectionError } from '@omniweaver/collector-engine';
import { SdkError, type AssetStore } from '@omniweaver/collector-sdk/host';

export const MAX_ASSET_RESPONSE_BYTES = 16 * 1024 * 1024;

/** MCP embeds the complete base64 value. Large media belongs on the existing
 * authenticated, streamed HTTP endpoint rather than in a JSON model response. */
export async function readBinaryAsset(store: AssetStore, id: string) {
  const found = await store.get(id, MAX_ASSET_RESPONSE_BYTES).catch((error) => {
    if (error instanceof SdkError && error.message === 'ASSET_TOO_LARGE')
      throw new CollectionError(
        'ASSET_TOO_LARGE',
        '资产超过整包读取上限，请使用鉴权 HTTP 资产接口流式读取。',
      );
    throw error;
  });
  if (found && found.body.length > MAX_ASSET_RESPONSE_BYTES)
    throw new CollectionError('ASSET_TOO_LARGE');
  return found;
}
