import DOMPurify from 'dompurify';
import { textPreview } from './text-preview';
import { marked, Renderer } from 'marked';
import type {
  CollectedItem,
  ContentKind,
} from '@omniweaver/collector-sdk/contracts';
import type { StoredItem } from '@omniweaver/collector-engine/contracts';
import { activeLanguage, t } from './i18n';
import './reading.css';

const escape = (value: unknown) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
const locale = () => (activeLanguage() === 'zh' ? 'zh-CN' : 'en-US');
const validAsset = (value: string) => /^[a-f0-9]{64}$/.test(value);
export const contentKind = (
  item: CollectedItem,
  fallback?: ContentKind,
): ContentKind => item.contentKind ?? fallback ?? 'document';

export function translatedDocument(item: StoredItem): StoredItem {
  const translation = item.translation;
  if (!translation) return item;
  return {
    ...item,
    title: item.title?.trim()
      ? translation.title?.trim() || item.title
      : undefined,
    summary:
      translation.summary ??
      (translation.truncation ? undefined : item.summary),
    content:
      translation.content ??
      (translation.truncation ? undefined : item.content),
    contentHtml:
      translation.content || translation.truncation
        ? undefined
        : item.contentHtml,
  };
}
export function translationLabel(
  item: StoredItem,
  showOriginal = false,
): string {
  return t(
    showOriginal
      ? 'translation.original'
      : item.translation?.truncation
        ? 'translation.excerpt'
        : 'translation.translated',
  );
}
export function itemPreview(item: StoredItem) {
  const title = item.title?.trim();
  const summary = item.summary?.trim();
  const content = item.content?.trim();
  const candidates = title ? [summary, content] : [content, summary];
  const normalizedTitle = title?.replace(/\s+/g, ' ');
  const text = candidates.find(
    (value) => value && value.replace(/\s+/g, ' ') !== normalizedTitle,
  );
  return textPreview(text ?? '', 180);
}
export function itemDisplayTitle(item: StoredItem) {
  const display = translatedDocument(item);
  const label = [display.title, display.summary, display.content, item.author]
    .map((part) => part?.trim())
    .find(Boolean);
  return label ? textPreview(label, 160) : t('item.untitled');
}

/** Only sanitized common HTML and host-owned assets reach presentation. */
export function contentBody(
  item: Pick<
    CollectedItem,
    'message' | 'contentHtml' | 'content' | 'summary' | 'attachments'
  >,
  readingContext?: { topicId: string },
): string {
  if (item.message?.deleted)
    return `<p class="message-deleted">${t('content.deleted')}</p>`;
  const fragment = DOMPurify.sanitize(item.contentHtml ?? '', {
    USE_PROFILES: { html: true },
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: [
      'style',
      'form',
      'input',
      'button',
      'textarea',
      'select',
      'iframe',
      'object',
      'embed',
      'track',
    ],
    FORBID_ATTR: ['style', 'id', 'name', 'class', 'tabindex'],
  }) ?? document.createDocumentFragment();
  for (const el of fragment.querySelectorAll('*')) {
    // Collected HTML cannot impersonate application controls or invoke delegated actions.
    for (const attr of [...el.attributes])
      if (
        (attr.name.startsWith('data-') && attr.name !== 'data-asset-id') ||
        attr.name.startsWith('on') ||
        ['src', 'srcset', 'poster', 'background', 'ping'].includes(attr.name)
      )
        el.removeAttribute(attr.name);
  }
  for (const el of fragment.querySelectorAll(
    'img,video,audio,source,a[data-asset-id]',
  )) {
    const id = el.getAttribute('data-asset-id') ?? '';
    for (const attr of ['src', 'srcset', 'poster', 'href', 'autoplay'])
      el.removeAttribute(attr);
    const media = ['VIDEO', 'AUDIO'].includes(el.tagName);
    const localSources =
      media &&
      [...el.querySelectorAll('source')].some((source) =>
        validAsset(source.getAttribute('data-asset-id') ?? ''),
      );
    if (!validAsset(id) && !localSources) {
      el.remove();
      continue;
    }
    if (validAsset(id))
      el.setAttribute(el.tagName === 'A' ? 'href' : 'src', `/api/assets/${id}`);
    if (el.tagName === 'IMG') {
      el.setAttribute('loading', 'lazy');
      el.setAttribute('alt', el.getAttribute('alt') || t('content.image'));
      const link = document.createElement('a');
      link.href = `/api/assets/${id}`;
      link.dataset.assetPreview = id;
      link.setAttribute('aria-label', t('content.previewImage'));
      el.replaceWith(link);
      link.append(el);
    }
    if (media) el.setAttribute('controls', '');
  }
  for (const link of fragment.querySelectorAll('a')) {
    const href = link.getAttribute('href') ?? '';
    const topicLink = /^#topic\/([a-f0-9-]{36})\?([^#]+)$/.exec(href);
    const params = topicLink ? new URLSearchParams(topicLink[2]) : null;
    if (
      readingContext &&
      topicLink?.[1] === readingContext.topicId &&
      params?.get('view') &&
      params.get('item') &&
      [...params.keys()].every((key) => ['view', 'item', 'original'].includes(key)) &&
      (!params.has('original') ||
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(
          params.get('original') ?? '',
        ))
    ) {
      link.removeAttribute('target');
      continue;
    }
    if (!/^\/api\/assets\/[a-f0-9]{64}$/.test(href)) {
      try {
        const url = new URL(href);
        if (
          !['https:', 'http:'].includes(url.protocol) ||
          url.username ||
          url.password
        )
          link.removeAttribute('href');
      } catch {
        link.removeAttribute('href');
      }
    }
    if (!link.hasAttribute('href')) {
      link.replaceWith(...link.childNodes);
      continue;
    }
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
  }
  for (const table of fragment.querySelectorAll('table')) {
    const scroll = document.createElement('div');
    scroll.className = 'reading-table';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute(
      'aria-label',
      table.caption?.textContent?.trim() || t('content.readingTable'),
    );
    table.replaceWith(scroll);
    scroll.append(table);
  }
  for (const pre of fragment.querySelectorAll('pre')) {
    pre.tabIndex = 0;
    pre.setAttribute('role', 'region');
    pre.setAttribute('aria-label', t('content.preformatted'));
  }
  const container = document.createElement('div');
  container.append(fragment);
  const body =
    container.innerHTML ||
    `<div class="content-plain">${escape(item.content || item.summary || (item.attachments?.length ? '' : t('content.noBody')))}</div>`;
  const attachments = (item.attachments ?? [])
    .filter((a) => validAsset(a.assetId))
    .map(
      (a) =>
        `<a class="content-attachment" href="/api/assets/${a.assetId}" target="_blank" rel="noopener noreferrer" download="${escape(a.name ?? '')}"><span aria-hidden="true">↗</span><span>${escape(a.name || t('content.attachment'))}<small>${escape(a.contentType || '')}${a.bytes === undefined ? '' : ` · ${Math.max(1, Math.ceil(a.bytes / 1024))} KB`}</small></span></a>`,
    )
    .join('');
  return `${body}${attachments ? `<div class="content-attachments">${attachments}</div>` : ''}`;
}

const markdownRenderer = new Renderer();
markdownRenderer.image = ({ href, text }) => {
  const asset = /^\/api\/assets\/([a-f0-9]{64})$/.exec(href);
  return asset
    ? `<img data-asset-id="${asset[1]}" alt="${escape(text)}">`
    : escape(text);
};

export function managedMarkdown(
  text: string,
  readingContext?: { topicId: string },
): string {
  return contentBody(
    {
      contentHtml: marked.parse(text, {
        async: false,
        gfm: true,
        breaks: true,
        renderer: markdownRenderer,
      }) as string,
    },
    readingContext,
  );
}

export function renderContentItems(
  items: StoredItem[],
  fallback?: ContentKind,
  before = '',
  itemAction: (item: StoredItem) => string = () => '',
): string {
  const messages = fallback === 'message';
  const ordered = messages
    ? [...items].sort(
        (a, b) => timestamp(a) - timestamp(b) || a.id.localeCompare(b.id),
      )
    : items;
  let lastDay = '';
  return `<div class="content-feed ${messages ? 'message-feed' : ''}"${messages ? ` tabindex="0" aria-label="${escape(t('content.messages'))}"` : ''}>${before}${ordered
    .map((item) => {
      const kind = contentKind(item, fallback);
      const stamp = new Date(item.publishedAt || item.firstSeenAt);
      const day = Number.isFinite(stamp.valueOf())
        ? stamp.toLocaleDateString(
            activeLanguage() === 'zh' ? 'zh-CN' : 'en-US',
            { year: 'numeric', month: 'long', day: 'numeric' },
          )
        : '';
      const divider =
        messages && day !== lastDay
          ? `<div class="message-day"><span>${escape(day)}</span></div>`
          : '';
      lastDay = day;
      const title = item.title?.trim();
      if (kind === 'document') {
        const document = translatedDocument(item);
        const preview = itemPreview(document);
        const documentTitle = document.title?.trim();
        const actions = itemAction(item);
        const previewHtml = preview ? `<p>${escape(preview)}</p>` : '';
        const heading = documentTitle
          ? `<header class="content-item-heading"><button class="content-detail-title" data-item="${escape(item.id)}">${escape(documentTitle)}</button>${actions}</header>`
          : '';
        const details = documentTitle
          ? ''
          : `<div class="content-item-actions"><button class="message-details" data-item="${escape(item.id)}">${t('content.details')}</button>${actions}</div>`;
        return `${divider}<article class="document-card">${heading}${previewHtml}<div class="content-meta">${escape(item.author || '')}<time>${escape(stamp.toLocaleString(locale(), { hour12: false }))}</time>${item.translation ? `<span class="translation-label">${t('translation.translated')}</span>` : ''}${details}</div></article>`;
      }
      if (kind === 'record')
        return `${divider}<article class="record-card"><header>${title ? `<strong>${escape(title)}</strong>` : ''}<div class="content-item-actions"><button class="message-details" data-item="${escape(item.id)}">${t('content.details')}</button>${itemAction(item)}</div></header>${contentBody(item)}<dl class="record-fields">${Object.entries(
          item.extra ?? {},
        )
          .map(
            ([key, value]) =>
              `<div><dt>${escape(key)}</dt><dd>${escape(typeof value === 'object' ? JSON.stringify(value) : value)}</dd></div>`,
          )
          .join('')}</dl></article>`;
      const sender = item.author?.trim() || t('content.unknownSender');
      const avatar = item.message?.avatarAssetId;
      const reply = item.message?.replyTo;
      return `${divider}<article class="message-entry" data-message-id="${escape(item.externalId)}"><div class="message-avatar" aria-hidden="true">${avatar && validAsset(avatar) ? `<img src="/api/assets/${avatar}" alt="" loading="lazy">` : escape([...sender][0])}</div><div class="message-main"><header><strong>${escape(sender)}</strong><time datetime="${escape(stamp.toISOString())}" title="${escape(stamp.toLocaleString(locale(), { hour12: false }))}">${escape(stamp.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', hour12: false }))}</time><div class="content-item-actions"><button class="message-details" data-item="${escape(item.id)}" aria-label="${escape(t('content.messageDetails'))}">${t('content.details')}</button>${itemAction(item)}</div></header>${reply ? `<blockquote class="message-reply">${reply.author ? `<strong>${escape(reply.author)}</strong>` : ''}<span>${escape(reply.content || t('content.reply'))}</span></blockquote>` : ''}<div class="message-body article-html">${title ? `<h4>${escape(title)}</h4>` : ''}${contentBody(item)}</div>${item.message?.conversationName ? `<div class="message-context">${escape(item.message.conversationName)}</div>` : ''}</div></article>`;
    })
    .join('')}</div>`;
}
function timestamp(item: StoredItem) {
  return new Date(item.publishedAt || item.firstSeenAt).valueOf();
}

const mounted = new WeakMap<
  HTMLElement,
  { identity: string; html: string; root: Element | null }
>();
/** Preserve reading position and playing media during background refreshes. */
export function mountContent(
  container: HTMLElement,
  html: string,
  identity: string,
) {
  const previous = mounted.get(container);
  const same =
    previous?.identity === identity &&
    previous.root === container.firstElementChild;
  if (same && previous.html === html) return;
  const active = document.activeElement;
  const focused =
    same && active instanceof HTMLButtonElement && container.contains(active)
      ? active
      : null;
  const focusAttribute = focused?.hasAttribute('data-item-actions')
    ? 'data-item-actions'
    : 'data-item';
  const focusId = focused?.getAttribute(focusAttribute);
  const oldFeed = same
    ? container.querySelector<HTMLElement>('.message-feed')
    : null;
  const bottom =
    !oldFeed ||
    oldFeed.scrollHeight - oldFeed.scrollTop - oldFeed.clientHeight < 40;
  const anchor =
    oldFeed &&
    [...oldFeed.querySelectorAll<HTMLElement>('[data-message-id]')].find(
      (entry) =>
        entry.getBoundingClientRect().bottom >
        oldFeed.getBoundingClientRect().top,
    );
  const anchorId = anchor?.dataset.messageId;
  const offset =
    anchor && oldFeed
      ? anchor.getBoundingClientRect().top - oldFeed.getBoundingClientRect().top
      : 0;
  const oldScroll = oldFeed?.scrollTop ?? 0;
  container.innerHTML = html;
  mounted.set(container, { identity, html, root: container.firstElementChild });
  if (focusId)
    container
      .querySelector<HTMLElement>(
        `button[${focusAttribute}="${CSS.escape(focusId)}"]`,
      )
      ?.focus({ preventScroll: true });
  const feed = container.querySelector<HTMLElement>('.message-feed');
  if (!feed) return;
  if (bottom) feed.scrollTop = feed.scrollHeight;
  else {
    const restored = [
      ...feed.querySelectorAll<HTMLElement>('[data-message-id]'),
    ].find((entry) => entry.dataset.messageId === anchorId);
    feed.scrollTop = restored
      ? restored.getBoundingClientRect().top -
        feed.getBoundingClientRect().top -
        offset
      : oldScroll;
  }
  let following = bottom;
  feed.addEventListener(
    'scroll',
    () => {
      following = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
    },
    { passive: true },
  );
  feed.addEventListener(
    'load',
    () => {
      if (following) feed.scrollTop = feed.scrollHeight;
    },
    true,
  );
}

export function previewAsset(
  id: string,
  gallery: string[] = [id],
  opener?: HTMLElement,
) {
  if (!validAsset(id)) return;
  const images = [...new Set(gallery.filter(validAsset))].slice(0, 100);
  if (!images.includes(id)) {
    images.unshift(id);
    if (images.length > 100) images.pop();
  }
  let index = images.indexOf(id);
  const trigger = opener ?? (document.activeElement as HTMLElement | null);
  const dialog = document.createElement('dialog');
  dialog.className = 'asset-lightbox';
  dialog.setAttribute('aria-label', t('content.previewImage'));
  dialog.innerHTML = `<div class="asset-lightbox-toolbar"><a data-image-original href="/api/assets/${id}" target="_blank" rel="noopener noreferrer">${t('content.openImage')}</a>${images.length > 1 ? `<button type="button" class="button secondary" data-image-previous aria-label="${t('content.previousImage')}">←</button><span data-image-position aria-live="polite"></span><button type="button" class="button secondary" data-image-next aria-label="${t('content.nextImage')}">→</button>` : ''}<button class="button secondary" data-image-close autofocus>${t('cancel')}</button></div><img src="/api/assets/${id}" alt="${t('content.image')}">`;
  const change = (next: number) => {
    index = Math.max(0, Math.min(images.length - 1, next));
    dialog.querySelector('img')!.src = '/api/assets/' + images[index];
    dialog.querySelector<HTMLAnchorElement>('[data-image-original]')!.href =
      '/api/assets/' + images[index];
    const previous = dialog.querySelector<HTMLButtonElement>(
      '[data-image-previous]',
    );
    const forward =
      dialog.querySelector<HTMLButtonElement>('[data-image-next]');
    if (previous && forward) {
      previous.disabled = index === 0;
      forward.disabled = index === images.length - 1;
      dialog.querySelector('[data-image-position]')!.textContent =
        `${index + 1} / ${images.length}`;
    }
  };
  dialog
    .querySelector('[data-image-previous]')
    ?.addEventListener('click', () => change(index - 1));
  dialog
    .querySelector('[data-image-next]')
    ?.addEventListener('click', () => change(index + 1));
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      change(index + (event.key === 'ArrowLeft' ? -1 : 1));
    }
  });
  change(index);
  dialog
    .querySelector('[data-image-close]')!
    .addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener(
    'close',
    () => {
      dialog.remove();
      trigger?.focus();
    },
    { once: true },
  );
  document.body.append(dialog);
  dialog.showModal();
}
