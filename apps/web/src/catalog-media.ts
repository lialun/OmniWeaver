import { previewAsset } from './content-view';
import { activeLanguage } from './i18n';
import { esc } from './topic-reader';

export type MediaAttachment = { assetId: string; contentType?: string };
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
export const durationLabel = (seconds: unknown) => {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0)
    return '';
  const s = Math.floor(seconds);
  return s >= 3600
    ? `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
    : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** Shared playback and recovery for catalog cards and record details. */
export function mountVideo(
  target: HTMLElement,
  assetId: string,
  title: string,
  previewFrame = false,
) {
  if (!/^[a-f0-9]{64}$/.test(assetId)) return;
  target.innerHTML = `<video controls playsinline preload="metadata" aria-label="${esc(title)}" src="/api/assets/${assetId}${previewFrame ? '#t=0.1' : ''}"></video>`;
  const player = target.querySelector('video')!;
  player.addEventListener('play', () => {
    target
      .closest('.tc-shell')
      ?.querySelectorAll('video')
      .forEach((other) => {
        if (other !== player) other.pause();
      });
  });
  player.addEventListener('error', () => {
    let feedback = target.querySelector<HTMLElement>('.tc-media-error');
    if (!feedback) {
      feedback = document.createElement('div');
      feedback.className = 'tc-media-error';
      target.append(feedback);
    }
    const hadFocus = feedback.contains(document.activeElement);
    feedback.innerHTML = `<span role="status">${tr('视频暂时无法播放', 'Video unavailable')}</span> <button type="button">${tr('重试播放', 'Retry playback')}</button>`;
    const retry = feedback.querySelector<HTMLButtonElement>('button')!;
    retry.addEventListener('click', () => {
      retry.disabled = true;
      feedback!.querySelector('[role="status"]')!.textContent = tr(
        '正在重新加载视频…',
        'Reloading video…',
      );
      player.focus({ preventScroll: true });
      player.load();
    });
    if (hadFocus) retry.focus({ preventScroll: true });
  });
  player.addEventListener('loadedmetadata', () => {
    target.querySelector('.tc-media-error')?.remove();
  });
}

/** Render only managed resources. No provider URLs or inferred media types. */
export function mountMedia(
  target: HTMLElement,
  attachments: MediaAttachment[],
  options: {
    title: string;
    duration?: unknown;
    open?: string;
  },
) {
  const valid = attachments.filter((a) => /^[a-f0-9]{64}$/.test(a.assetId));
  const video = valid.find((a) => a.contentType?.startsWith('video/'));
  const images = valid.filter((a) => a.contentType?.startsWith('image/'));
  target.classList.add('tc-visual');
  target.classList.toggle('is-empty', !video && !images.length);
  if (video) {
    const duration = durationLabel(options.duration);
    mountVideo(target, video.assetId, options.title, true);
    target.insertAdjacentHTML(
      'beforeend',
      `<span class="tc-media-kind">${tr('视频', 'Video')}${duration ? ' · ' + duration : ''}</span>`,
    );
  } else if (images.length) {
    target.innerHTML = `<div class="tc-gallery" role="group" aria-label="${tr('作品图片', 'Images')}">${images.map((a, i) => `<${options.open ? 'button type="button" data-record="' + esc(options.open) + '"' : 'button type="button" data-preview-image="' + a.assetId + '" aria-label="' + tr('放大图片', 'Enlarge image') + ' ' + (i + 1) + '"'} class="tc-slide"><img loading="lazy" src="/api/assets/${a.assetId}" alt="${esc(options.title)} · ${i + 1}/${images.length}"></button>`).join('')}</div><span class="tc-media-kind">${tr('图文', 'Images')} · <span data-image-position>1</span>/${images.length}</span>${images.length > 1 ? `<button type="button" class="tc-gallery-prev" aria-label="${tr('上一张图片', 'Previous image')}">‹</button><button type="button" class="tc-gallery-next" aria-label="${tr('下一张图片', 'Next image')}">›</button>` : ''}`;
    const gallery = target.querySelector<HTMLElement>('.tc-gallery')!;
    target
      .querySelectorAll<HTMLButtonElement>('[data-preview-image]')
      .forEach((button) =>
        button.addEventListener('click', () =>
          previewAsset(
            button.dataset.previewImage!,
            images.map((a) => a.assetId),
            button,
          ),
        ),
      );
    const update = () => {
      const index = Math.round(
        gallery.scrollLeft / Math.max(gallery.clientWidth, 1),
      );
      target.querySelector('[data-image-position]')!.textContent = String(
        index + 1,
      );
      const prev = target.querySelector<HTMLButtonElement>('.tc-gallery-prev');
      const next = target.querySelector<HTMLButtonElement>('.tc-gallery-next');
      if (prev) prev.disabled = index <= 0;
      if (next) next.disabled = index >= images.length - 1;
    };
    gallery.addEventListener('scroll', update, { passive: true });
    for (const [selector, sign] of [
      ['.tc-gallery-prev', -1],
      ['.tc-gallery-next', 1],
    ] as const)
      target.querySelector(selector)?.addEventListener('click', () =>
        gallery.scrollBy({
          left: sign * gallery.clientWidth,
          behavior: matchMedia('(prefers-reduced-motion: reduce)').matches
            ? 'instant'
            : 'smooth',
        }),
      );
    update();
    target.querySelectorAll('img').forEach((image) =>
      image.addEventListener(
        'error',
        () => {
          image.alt = tr('图片暂时无法读取', 'Image unavailable');
        },
        { once: true },
      ),
    );
  } else {
    target.innerHTML = `<div class="tc-visual-empty"><span aria-hidden="true">▧</span><span>${tr('暂无本地媒体', 'No local media')}</span></div>`;
  }
}
