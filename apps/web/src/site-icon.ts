function attribute(value: string) {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ]!,
  );
}

/** Same image loading and initial fallback for data sources and account websites. */
export function siteIcon(name: string, url: string, className: string) {
  return `<span class="site-avatar ${className}" aria-hidden="true">${attribute(Array.from(name)[0] || '?')}<img class="site-icon-image" src="${attribute(url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"/></span>`;
}
export function hydrateSiteIcons(root: HTMLElement) {
  root
    .querySelectorAll<HTMLImageElement>('.site-icon-image')
    .forEach((image) => {
      const update = () => {
        image.hidden = image.naturalWidth === 0;
      };
      image.addEventListener('load', update);
      image.addEventListener('error', () => {
        image.hidden = true;
      });
      if (image.complete) update();
    });
}
