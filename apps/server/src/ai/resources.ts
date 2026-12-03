import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  CollectionError,
  collectorContract,
} from '@omniweaver/collector-engine';
import { authDeclarations } from '@omniweaver/collector-sdk/auth/host';
import { readOperatorSkill } from './context.ts';
import type { OmniToolRegistry, PlatformServices } from './tools/index.ts';

/** Platform-owned resources only: never resolve arbitrary URLs or host paths. */
export async function readTextResource(
  options: PlatformServices,
  uri: string,
  registry?: OmniToolRegistry,
) {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new CollectionError('INVALID_ARGUMENT', '无效的平台资源地址');
  }
  if (
    url.protocol !== 'omniweaver:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new CollectionError('INVALID_ARGUMENT', '只支持平台资源地址');
  let parts: string[];
  try {
    parts = url.pathname
      .slice(1)
      .split('/')
      .map((part) => decodeURIComponent(part));
  } catch {
    throw new CollectionError('INVALID_ARGUMENT');
  }
  if (
    parts.some(
      (part) => !part || part === '..' || part === '.' || /[\\/]/.test(part),
    )
  )
    throw new CollectionError('INVALID_ARGUMENT');
  let content: string | undefined;
  let mimeType = 'text/plain; charset=utf-8';
  if (registry && url.hostname === 'tool-schemas' && parts.length === 1) {
    content = JSON.stringify(
      await registry.invoke('platform_tool_describe', { name: parts[0] }),
      null,
      2,
    );
  } else if (
    registry &&
    url.hostname === 'contracts' &&
    parts[0] === 'full' &&
    parts.length === 1
  ) {
    content = JSON.stringify(
      await registry.invoke('platform_contract', {}),
      null,
      2,
    );
  } else if (
    registry &&
    parts.length === 2 &&
    parts[1] === 'full' &&
    ['sources', 'adapters', 'auth-drivers'].includes(url.hostname)
  ) {
    const name =
      url.hostname === 'sources'
        ? 'sources_get'
        : url.hostname === 'adapters'
          ? 'platform_adapters_get'
          : 'auth_drivers_get';
    content = JSON.stringify(
      await registry.invoke(
        name,
        url.hostname === 'sources'
          ? { id: parts[0], includeCode: true }
          : { key: parts[0] },
      ),
      null,
      2,
    );
  } else if (
    url.hostname === 'contracts' &&
    parts.length === 1 &&
    ['collector', 'auth'].includes(parts[0]!)
  ) {
    content =
      parts[0] === 'collector'
        ? JSON.stringify(collectorContract(), null, 2)
        : authDeclarations;
  } else if (
    url.hostname === 'items' &&
    parts.length === 2 &&
    parts[1] === 'body'
  ) {
    const item = await options.sources.getItem(parts[0]!);
    if (!item) throw new CollectionError('ITEM_NOT_FOUND');
    content = item.contentHtml ?? item.content ?? '';
    if (item.contentHtml) mimeType = 'text/html; charset=utf-8';
  } else if (
    url.hostname === 'sources' &&
    parts.length === 2 &&
    parts[1] === 'code'
  ) {
    content = (await options.sources.get(parts[0]!, true))?.code;
  } else if (
    url.hostname === 'adapters' &&
    parts.length === 2 &&
    parts[1] === 'code'
  ) {
    content = (await options.engine.store.getPlatformAdapter(parts[0]!))?.code;
  } else if (
    url.hostname === 'auth-drivers' &&
    parts.length === 2 &&
    parts[1] === 'code'
  ) {
    content = (await options.auth.driver(parts[0]!))?.code;
  } else if (url.hostname === 'skills' && parts.length >= 2) {
    content = readOperatorSkill(
      options.skillsRoot,
      parts[0]!,
      parts.slice(1).join('/'),
    ).content;
    mimeType = 'text/markdown; charset=utf-8';
  } else if (
    url.hostname === 'docs' &&
    parts.length === 1 &&
    /^[a-z0-9-]+$/.test(parts[0]!)
  ) {
    try {
      content = await readFile(
        join(options.docsRoot, parts[0] + '.md'),
        'utf8',
      );
    } catch {
      throw new CollectionError('RESOURCE_NOT_FOUND');
    }
    mimeType = 'text/markdown; charset=utf-8';
  } else
    throw new CollectionError('RESOURCE_NOT_FOUND', '不支持的平台资源地址');
  if (content === undefined) throw new CollectionError('RESOURCE_NOT_FOUND');
  return {
    uri,
    mimeType,
    content,
    version: createHash('sha256').update(content).digest('hex'),
  };
}

export function toolResourceUris(name: string, input: unknown, output?: unknown): string[] {
  const args =
    input && typeof input === 'object'
      ? (input as Record<string, unknown>)
      : {};
  const encode = (key: string) =>
    typeof args[key] === 'string' ? encodeURIComponent(args[key]) : '';
  if (name === 'sources_create' && output && typeof output === 'object' && 'id' in output && typeof output.id === 'string')
    return [`omniweaver://sources/${encodeURIComponent(output.id)}/full`, `omniweaver://sources/${encodeURIComponent(output.id)}/code`];
  if (name === 'sources_update' && encode('id'))
    return [`omniweaver://sources/${encode('id')}/full`, `omniweaver://sources/${encode('id')}/code`];
  if (name === 'platform_tool_describe' && encode('name'))
    return [`omniweaver://tool-schemas/${encode('name')}`];
  if (name === 'platform_contract')
    return [
      'omniweaver://contracts/full',
      'omniweaver://contracts/collector',
      'omniweaver://contracts/auth',
    ];
  if (name === 'sources_get' && encode('id'))
    return [
      `omniweaver://sources/${encode('id')}/code`,
      `omniweaver://sources/${encode('id')}/full`,
    ];
  if (name === 'platform_adapters_get' && encode('key'))
    return [
      `omniweaver://adapters/${encode('key')}/code`,
      `omniweaver://adapters/${encode('key')}/full`,
    ];
  if (name === 'auth_drivers_get' && encode('key'))
    return [
      `omniweaver://auth-drivers/${encode('key')}/code`,
      `omniweaver://auth-drivers/${encode('key')}/full`,
    ];
  if (name === 'items_get' && encode('id'))
    return [`omniweaver://items/${encode('id')}/body`];
  if (name === 'skills_read' && encode('id'))
    return [
      `omniweaver://skills/${encode('id')}/${String(args.path ?? 'SKILL.md')
        .split('/')
        .map(encodeURIComponent)
        .join('/')}`,
    ];
  if (name === 'platform_docs_read' && encode('id'))
    return [`omniweaver://docs/${encode('id')}`];
  return [];
}
