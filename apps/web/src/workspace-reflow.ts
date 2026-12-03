/** Keep visible collection, discovery and catalog reading through responsive reflow. */
export function preserveWorkspaceReading() {
  let viewport = `${innerWidth}:${innerHeight}`;
  let frame = 0;
  let anchor:
    | {
        node: HTMLElement;
        hash: string;
        offset: number;
        height: number;
        focus: boolean;
      }
    | undefined;
  const root = () =>
    [
      ...document.querySelectorAll<HTMLElement>(
        '#collection-view, #research-page, #topics-page .tc-shell',
      ),
    ].find((node) => node.checkVisibility());
  const viewportTop = () =>
    document
      .querySelector<HTMLElement>('.platform-mobile-navigation')
      ?.getBoundingClientRect().bottom ?? 0;
  const area = (node: HTMLElement) => {
    for (
      let parent = node.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      if (
        /(auto|scroll)/.test(getComputedStyle(parent).overflowY) &&
        parent.scrollHeight > parent.clientHeight &&
        parent !== document.scrollingElement
      ) {
        const rect = parent.getBoundingClientRect();
        return {
          owner: parent,
          top: Math.max(viewportTop(), rect.top),
          bottom: Math.min(innerHeight, rect.bottom),
        };
      }
    }
    return {
      owner: document.scrollingElement!,
      top: viewportTop(),
      bottom: innerHeight,
    };
  };
  const visible = (node: HTMLElement) => {
    if (!node.checkVisibility()) return false;
    const rect = node.getBoundingClientRect();
    let top = viewportTop(),
      bottom = innerHeight;
    for (
      let parent = node.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      if (
        /(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowY)
      ) {
        const bounds = parent.getBoundingClientRect();
        top = Math.max(top, bounds.top);
        bottom = Math.min(bottom, bounds.bottom);
      }
    }
    return rect.height > 0 && rect.bottom > top && rect.top < bottom;
  };
  const remember = () => {
    // Resize can dispatch scroll before resize; do not overwrite the old position.
    if (frame || viewport !== `${innerWidth}:${innerHeight}`) return;
    anchor = undefined;
    const host = root();
    if (!host || document.querySelector('dialog[open]')) return;
    const focus = document.activeElement;
    const focused =
      focus instanceof HTMLElement && host.contains(focus) && visible(focus);
    if (!focused && !document.scrollingElement?.scrollTop) return;
    const node = focused
      ? focus
      : [
          ...host.querySelectorAll<HTMLElement>(
            '.article-entry, #source-detail h2, .tabs-row, .research-head, .research-body h3, .research-body p, .research-body summary, .research-body pre, .research-candidate, .tc-media-card h2, .tc-media-card .tc-insight, .tc-card',
          ),
        ].find(visible);
    if (!node) return;
    const rect = node.getBoundingClientRect();
    anchor = {
      node,
      hash: location.hash,
      offset: rect.top - area(node).top,
      height: rect.height,
      focus: focused,
    };
  };
  window.addEventListener('scroll', remember, { capture: true, passive: true });
  document.addEventListener('focusin', remember);
  window.addEventListener('resize', () => {
    cancelAnimationFrame(frame);
    const saved = anchor;
    frame = requestAnimationFrame(() => {
      frame = 0;
      viewport = `${innerWidth}:${innerHeight}`;
      if (
        saved &&
        saved.hash === location.hash &&
        saved.node.isConnected &&
        saved.node.checkVisibility() &&
        root()?.contains(saved.node) &&
        !document.querySelector('dialog[open]')
      ) {
        if (saved.focus && document.activeElement === saved.node) {
          saved.node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          const rect = saved.node.getBoundingClientRect();
          if (rect.bottom > innerHeight)
            window.scrollBy(0, rect.bottom - innerHeight + 16);
          else if (rect.top < viewportTop())
            window.scrollBy(0, rect.top - viewportTop() - 16);
        } else {
          const { owner, top, bottom } = area(saved.node);
          const rect = saved.node.getBoundingClientRect();
          const offset =
            saved.offset < 0
              ? (saved.offset * rect.height) / saved.height
              : Math.min(
                  saved.offset,
                  Math.max(0, bottom - top - Math.min(rect.height, 44)),
                );
          owner.scrollTop += rect.top - top - offset;
        }
      }
      remember();
    });
  });
}
