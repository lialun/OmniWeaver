import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeText, htmlQuery } from '@omniweaver/collector-sdk/host';
import type { HttpRequester } from '@omniweaver/collector-sdk/host';

export interface SiteIcon {
  body: Buffer;
  contentType: string;
}

// Sniff bytes instead of trusting remote Content-Type (error pages often lie).
function imageType(body: Buffer): string | undefined {
  if (body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    return 'image/png';
  if (body.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')))
    return 'image/jpeg';
  if (/^GIF8[79]a/.test(body.subarray(0, 6).toString('ascii')))
    return 'image/gif';
  if (body.subarray(0, 4).equals(Buffer.from('00000100', 'hex')))
    return 'image/x-icon';
  if (
    body.subarray(0, 4).toString() === 'RIFF' &&
    body.subarray(8, 12).toString() === 'WEBP'
  )
    return 'image/webp';
  const text = body.toString('utf8').trim();
  // SVG is only rendered as an image, behind CSP sandbox/default-src none.
  // Reject active markup and DTDs as an additional conservative filter.
  if (
    /^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg\b/i.test(text) &&
    !/<!\s*(?:DOCTYPE|ENTITY)|<\?xml-stylesheet|<\s*(?:script|foreignObject|iframe|object|embed)\b|\son[a-z]+\s*=/i.test(
      text,
    )
  )
    return 'image/svg+xml';
  return undefined;
}

function absolute(value: string, base: string): string | undefined {
  try {
    if (value.startsWith('data:image/')) return value;
    const url = new URL(value, base);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return;
    url.hash = '';
    return url.href;
  } catch {
    return;
  }
}

function inlineImage(url: string): Buffer | undefined {
  // Bounded image data URLs are local bytes; all network URLs still use the broker.
  if (url.length > 360 * 1024) return;
  const match =
    /^data:image\/[a-z0-9.+-]+(?:;charset=[a-z0-9-]+)?(;base64)?,([\s\S]*)$/i.exec(
      url,
    );
  if (!match) return;
  try {
    return match[1]
      ? Buffer.from(match[2], 'base64')
      : Buffer.from(decodeURIComponent(match[2]));
  } catch {
    return;
  }
}

function pageHints(text: string, pageUrl: string, isHtml: boolean) {
  const icons: string[] = [];
  const manifests: string[] = [];
  const homes: string[] = [];
  if (isHtml) {
    const base = htmlQuery(text, {
      selector: 'base[href]',
      limit: 1,
      fields: { href: { attr: 'href' } },
    })[0]?.href;
    const baseUrl = base ? (absolute(base, pageUrl) ?? pageUrl) : pageUrl;
    const links = htmlQuery(text, {
      selector: 'link[rel][href]',
      limit: 64,
      fields: {
        rel: { attr: 'rel' },
        href: { attr: 'href' },
        sizes: { attr: 'sizes' },
        media: { attr: 'media' },
      },
      baseUrl,
    });
    // Prefer general-purpose icons at card size; touch/mask icons are fallbacks.
    const score = (link: (typeof links)[number]) => {
      const rel = link.rel.toLowerCase().split(/\s+/);
      const size = Number(link.sizes.match(/(\d+)x\d+/)?.[1] ?? 64);
      return (
        (rel.includes('icon') ? 0 : 1000) +
        (link.media ? 500 : 0) +
        Math.abs(size - 64)
      );
    };
    for (const link of links.sort((a, b) => score(a) - score(b))) {
      const rel = link.rel.toLowerCase().split(/\s+/);
      if (
        rel.some((value) =>
          [
            'icon',
            'apple-touch-icon',
            'apple-touch-icon-precomposed',
            'mask-icon',
          ].includes(value),
        )
      )
        icons.push(link.href);
      if (rel.includes('manifest')) manifests.push(link.href);
    }
  } else if (!/<!\s*(?:DOCTYPE|ENTITY)/i.test(text)) {
    // Only feed-level metadata, never article images or article links.
    const head = text.split(/<(?:item|entry)\b/i)[0];
    if (/^\s*\{/.test(head)) {
      try {
        const feed = JSON.parse(text);
        if (typeof feed.icon === 'string') icons.push(feed.icon);
        if (typeof feed.favicon === 'string') icons.push(feed.favicon);
        if (typeof feed.home_page_url === 'string')
          homes.push(feed.home_page_url);
      } catch {
        /* Not a JSON feed. */
      }
    } else {
      for (const match of head.matchAll(/<(?:icon|logo)\b[^>]*>([^<]+)<\//gi))
        icons.push(match[1].trim());
      const image = /<image\b[^>]*>[\s\S]*?<url\b[^>]*>([^<]+)<\/url>/i.exec(
        head,
      )?.[1];
      if (image) icons.push(image.trim());
      const home = /<link\b[^>]*>([^<]+)<\/link>/i.exec(head)?.[1];
      if (home) homes.push(home.trim());
      const links = htmlQuery(head, {
        selector: 'link[href]',
        limit: 8,
        fields: {
          href: { attr: 'href' },
          rel: { attr: 'rel' },
          type: { attr: 'type' },
        },
      });
      homes.push(
        ...links
          .filter(
            (link) =>
              (!link.rel || link.rel === 'alternate') &&
              (!link.type || link.type.includes('html')),
          )
          .map((link) => link.href),
      );
    }
  }
  return {
    icons: icons
      .map((url) => absolute(url, pageUrl))
      .filter((url): url is string => !!url),
    manifests: manifests.slice(0, 2),
    homes: homes
      .map((url) => absolute(url, pageUrl))
      .filter((url): url is string => !!url),
  };
}

/** Shared, bounded icon discovery and local cache for sources and account websites. */
export function createSiteIcons(
  requestFor: (useProxy: boolean) => Promise<HttpRequester>,
  directory = join(process.cwd(), 'data', 'icons'),
) {
  const failures = new Map<string, number>();
  const pending = new Map<string, Promise<SiteIcon | undefined>>();
  const lifetime = new AbortController();
  // Icon discovery is optional enrichment. Retain only one small reference
  // per URL, never a run, source definition, response or waiting caller.
  const scheduled = new Map<string, { url: string; useProxy: boolean }>();
  function startAvailable() {
    while (!lifetime.signal.aborted && pending.size < 4 && scheduled.size) {
      const [url, source] = scheduled.entries().next().value!;
      scheduled.delete(url);
      void collect(source).catch(() => {});
    }
  }
  function remember(key: string, icon?: SiteIcon) {
    if (icon) failures.delete(key);
    else {
      const now = Date.now();
      for (const [id, expires] of failures)
        if (expires <= now) failures.delete(id);
      failures.set(key, now + 86400_000);
    }
    return icon;
  }
  async function readIcon(source: {
    url: string;
  }): Promise<SiteIcon | undefined> {
    const key = createHash('sha256').update(source.url).digest('hex');
    try {
      const body = await readFile(join(directory, `${key}.icon`));
      const contentType =
        body.length <= 256 * 1024 ? imageType(body) : undefined;
      return contentType ? { body, contentType } : undefined;
    } catch {
      return undefined;
    }
  }
  async function collect(source: {
    url: string;
    useProxy: boolean;
  }): Promise<SiteIcon | undefined> {
    if (lifetime.signal.aborted) return undefined;
    const key = createHash('sha256').update(source.url).digest('hex');
    if ((failures.get(key) ?? 0) > Date.now()) return undefined;
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= 4) {
      await Promise.race(pending.values());
      return collect(source);
    }
    const task = (async () => {
      let icon: SiteIcon | undefined;
      try {
        const path = join(directory, `${key}.icon`);
        const saved = await readIcon(source);
        if (saved) return saved;
        if (lifetime.signal.aborted) return undefined;
        const request = await requestFor(source.useProxy);
        const signal = AbortSignal.any([
          lifetime.signal,
          AbortSignal.timeout(20_000),
        ]);
        let requests = 0;
        const get = (url: string, binary = false) => {
          if (++requests > 24 || signal.aborted) throw new Error('ICON_LIMIT');
          return request(
            url,
            {
              binary,
              maxBytes: binary ? 256 * 1024 : 512 * 1024,
              timeoutMs: 4000,
            },
            signal,
          );
        };
        const visited = new Set<string>();
        const tryImages = async (urls: string[]) => {
          for (const url of [...new Set(urls)].slice(0, 6)) {
            if (visited.has(url)) continue;
            visited.add(url);
            try {
              const response = url.startsWith('data:')
                ? undefined
                : await get(url, true);
              const body = response
                ? response.status === 200
                  ? response.body
                  : undefined
                : inlineImage(url);
              const contentType =
                body && body.length <= 256 * 1024 ? imageType(body) : undefined;
              if (body && contentType) return { body, contentType };
            } catch {
              /* Try the next candidate. */
            }
          }
          return undefined;
        };
        const origin = new URL(source.url).origin;
        const origins = new Set([origin]);
        const pages = [source.url];
        const manifests: string[] = [];
        // Inspect the entry first, then its declared website and origin homepage.
        for (
          let index = 0;
          index < pages.length && index < 3 && !icon;
          index++
        ) {
          try {
            const page = await get(pages[index]);
            if (page.status === 200) {
              origins.add(new URL(page.url).origin);
              const hints = pageHints(
                decodeText(page.body, page.headers['content-type']),
                page.url,
                /text\/html|application\/xhtml\+xml/i.test(
                  page.headers['content-type'] ?? '',
                ),
              );
              icon = await tryImages(hints.icons);
              manifests.push(
                ...hints.manifests
                  .map((url) => absolute(url, page.url))
                  .filter((url): url is string => !!url),
              );
              for (const home of hints.homes.slice(0, 1))
                if (!pages.includes(home)) pages.push(home);
            }
          } catch {
            /* Failed entry pages must not prevent homepage/favicon fallback. */
          }
          for (const site of origins)
            if (!pages.includes(`${site}/`)) pages.push(`${site}/`);
        }
        if (!icon)
          for (const url of [...new Set(manifests)].slice(0, 2)) {
            try {
              const response = await get(url);
              if (response.status !== 200) continue;
              const manifest = JSON.parse(
                decodeText(response.body, response.headers['content-type']),
              );
              if (!Array.isArray(manifest.icons)) continue;
              const urls = manifest.icons
                .slice(0, 16)
                .filter(
                  (entry: unknown): entry is { src: string } =>
                    !!entry &&
                    typeof entry === 'object' &&
                    typeof (entry as { src?: unknown }).src === 'string',
                )
                .map((entry: { src: string }) =>
                  absolute(entry.src, response.url),
                )
                .filter((url: string | undefined): url is string => !!url);
              icon = await tryImages(urls);
              if (icon) break;
            } catch {
              /* Missing or malformed manifests are optional. */
            }
          }
        // Every conventional favicon is tried before less common guessed filenames.
        if (!icon)
          icon = await tryImages(
            [...origins].map((site) => `${site}/favicon.ico`),
          );
        if (!icon)
          icon = await tryImages(
            [...origins].flatMap((site) =>
              ['/favicon.png', '/favicon.svg', '/apple-touch-icon.png'].map(
                (path) => site + path,
              ),
            ),
          );
        if (icon) {
          await mkdir(directory, { recursive: true });
          const temporary = `${path}.${randomUUID()}.tmp`;
          try {
            await writeFile(temporary, icon.body, { flag: 'wx', mode: 0o644 });
            await rename(temporary, path);
          } finally {
            await rm(temporary, { force: true }).catch(() => {});
          }
        }
      } catch {
        // A failed download or save is retried later, with the initial as fallback.
        icon = undefined;
      }
      return remember(key, icon);
    })();
    pending.set(key, task);
    try {
      return await task;
    } finally {
      pending.delete(key);
      startAvailable();
    }
  }
  return {
    get: readIcon,
    collect,
    schedule({url,useProxy}:{url:string;useProxy:boolean}) {
      if(lifetime.signal.aborted)return;
      // Saturation is temporary. An unadmitted URL remains eligible next run.
      if(scheduled.size>=1024&&!scheduled.has(url))return;
      scheduled.set(url,{url,useProxy});
      startAvailable();
    },
    async close() {
      scheduled.clear();
      lifetime.abort();
      await Promise.allSettled([...pending.values()]);
    },
  };
}
