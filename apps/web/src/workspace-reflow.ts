/** Keep visible workspace and source-article reading through responsive reflow. */
export function preserveWorkspaceReading() {
  let viewport = `${innerWidth}:${innerHeight}`;
  let frame = 0;
  let pointerPressed = false;
  let anchor:
    | {
        node: HTMLElement;
        hash: string;
        offset: number;
        height: number;
        focus: boolean;
        active: Element | null;
        scroller: Element;
        scrollTop: number;
        pixelRatio: number;
      }
    | undefined;
  const openDialog = () =>
    document.activeElement?.closest<HTMLDialogElement>('dialog[open]') ??
    document.querySelector<HTMLDialogElement>('dialog[open]');
  const root = () => {
    const modal = openDialog();
    if (modal) return modal;
    const management = document.querySelector<HTMLElement>('#topic-management');
    if (
      management?.checkVisibility() &&
      (management.contains(document.activeElement) ||
        document.querySelector<HTMLElement>('#main-content')?.inert)
    )
      return management;
    return [
      ...document.querySelectorAll<HTMLElement>(
        '#collection-view, #research-page, #topics-page :is(.tc-shell, .topic-reader-embedded, .topic-editor), #settings-page, #chat-page, #tasks-page .task-assistant',
      ),
    ].find((node) => node.checkVisibility());
  };
  const revealFocus = (node: HTMLElement) => {
    const before = node.getBoundingClientRect();
    const visibleArea = area(node);
    if (
      before.top >= visibleArea.top &&
      before.bottom <= visibleArea.bottom &&
      before.left >= 0 &&
      before.right <= innerWidth
    )
      return;
    node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const rect = node.getBoundingClientRect();
    const { owner, top, bottom } = area(node);
    const gap = Math.min(12, Math.max(0, (bottom - top - rect.height) / 2));
    if (rect.height <= bottom - top) {
      if (rect.bottom > bottom) owner.scrollTop += rect.bottom - bottom + gap;
      else if (rect.top < top) owner.scrollTop += rect.top - top - gap;
    }
    // At an inner scroller's limit, the page can still reveal the remaining edge.
    if (!openDialog() && owner !== document.scrollingElement) {
      const final = node.getBoundingClientRect();
      const pageTop = viewportTop(node),
        pageBottom = viewportBottom(node);
      if (final.height <= pageBottom - pageTop) {
        const pageGap = Math.min(12, (pageBottom - pageTop - final.height) / 2);
        if (final.bottom > pageBottom)
          document.scrollingElement!.scrollTop +=
            final.bottom - pageBottom + pageGap;
        else if (final.top < pageTop)
          document.scrollingElement!.scrollTop += final.top - pageTop - pageGap;
      }
    }
  };
  const viewportTop = (node: HTMLElement) => {
    const modal = openDialog();
    if (modal) {
      const bounds = modal.getBoundingClientRect();
      const header = modal.querySelector(
        '.drawer-top, .tc-dialog-header, .report-modal-header',
      );
      return Math.max(
        0,
        bounds.top + modal.clientTop,
        header &&
          !header.contains(node) &&
          ['sticky', 'fixed'].includes(getComputedStyle(header).position)
          ? header.getBoundingClientRect().bottom
          : 0,
      );
    }
    return (
      document
        .querySelector<HTMLElement>('.platform-mobile-navigation')
        ?.getBoundingClientRect().bottom ?? 0
    );
  };
  const viewportBottom = (node: HTMLElement) => {
    const modal = openDialog();
    if (!modal) return innerHeight;
    const footer = modal.querySelector(
      '.report-modal-footer, .config-form .settings-actions',
    );
    return Math.min(
      innerHeight,
      modal.getBoundingClientRect().top + modal.clientTop + modal.clientHeight,
      footer &&
        !footer.contains(node) &&
        ['sticky', 'fixed'].includes(getComputedStyle(footer).position)
        ? footer.getBoundingClientRect().top
        : innerHeight,
    );
  };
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
          top: Math.max(viewportTop(node), rect.top),
          bottom: Math.min(viewportBottom(node), rect.bottom),
        };
      }
    }
    return {
      owner: document.scrollingElement!,
      top: viewportTop(node),
      bottom: viewportBottom(node),
    };
  };
  const visible = (node: HTMLElement) => {
    if (!node.checkVisibility()) return false;
    const rect = node.getBoundingClientRect();
    let top = viewportTop(node),
      bottom = viewportBottom(node);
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
    if (!host) return;
    const focus = document.activeElement;
    const focused =
      focus instanceof HTMLElement &&
      host.contains(focus) &&
      !focus.closest('.drawer-top') &&
      !focus.matches('#chat-messages') &&
      visible(focus) &&
      focus.getBoundingClientRect().height <=
        area(focus).bottom - area(focus).top;
    // Other dialogs own their contents; only carry their currently visible focus.
    if (host.matches('dialog:not(#article-dialog)') && !focused) return;
    if (
      !focused &&
      !(host.matches('dialog')
        ? host.scrollTop
        : document.scrollingElement?.scrollTop ||
          host.querySelector('#chat-messages, .topic-management-body')
            ?.scrollTop)
    )
      return;
    const node = focused
      ? focus
      : ([
          ...host.querySelectorAll<HTMLElement>(
            '.topic-editor :is(h2, legend, summary, label), .topic-manager-section h2, .topic-simple-source, .topic-update-entry, .topic-operation-heading, .topic-flow-row, .topic-source-row, .chat-markdown :is(p, h1, h2, h3, li, pre, table, summary), .article-entry, #source-detail h2, .tabs-row, .research-head, .research-body h3, .research-body p, .research-body summary, .research-body pre, .research-candidate, .tc-media-card h2, .tc-media-card .tc-insight, .tc-card, .tc-article-body :is(p, h2, h3, li, pre, summary, dd), #article-title, .article-summary p, .article-html :is(p, h1, h2, h3, h4, li, pre, table, .content-plain), .drawer-body summary, .record-info dd',
          ),
        ].find(visible) ??
        [
          ...host.querySelectorAll<HTMLElement>(
            '.tc-article-body .tc-prose, .article-html',
          ),
        ].find(visible));
    if (!node) return;
    const rect = node.getBoundingClientRect();
    const bounds = area(node);
    anchor = {
      node,
      hash: location.hash,
      offset: rect.top - bounds.top,
      height: rect.height,
      focus: focused,
      active: document.activeElement,
      scroller: bounds.owner,
      scrollTop: bounds.owner.scrollTop,
      pixelRatio: devicePixelRatio,
    };
  };
  const cancelReflow = () => {
    if (!frame) return;
    cancelAnimationFrame(frame);
    frame = 0;
    viewport = `${innerWidth}:${innerHeight}`;
    remember();
  };
  window.addEventListener('scroll', remember, { capture: true, passive: true });
  window.addEventListener('wheel', cancelReflow, {
    capture: true,
    passive: true,
  });
  // Component handlers may update the address after focusin, without scrolling.
  document.addEventListener('click', remember);
  document.addEventListener('keydown', () => {
    cancelReflow();
    remember();
  });
  document.addEventListener(
    'pointerdown',
    () => {
      cancelReflow();
      pointerPressed = true;
    },
    true,
  );
  for (const event of ['pointerup', 'pointercancel'])
    document.addEventListener(
      event,
      () => {
        pointerPressed = false;
      },
      true,
    );
  window.addEventListener('blur', () => {
    pointerPressed = false;
  });
  document.addEventListener('focusin', () => {
    remember();
    // Moving a pointer-pressed target before release can cancel its click.
    if (pointerPressed) return;
    const host = root();
    const focused = document.activeElement;
    const focusOwner =
      focused instanceof HTMLElement ? area(focused).owner : undefined;
    const focusScroll = focusOwner?.scrollTop;
    const pageScroll = document.scrollingElement?.scrollTop;
    if (
      host &&
      focused instanceof HTMLElement &&
      host.contains(focused) &&
      !focused.closest('.drawer-top')
    )
      requestAnimationFrame(() => {
        if (
          root() === host &&
          !pointerPressed &&
          document.activeElement === focused &&
          focusOwner?.scrollTop === focusScroll &&
          document.scrollingElement?.scrollTop === pageScroll &&
          focused.checkVisibility()
        ) {
          revealFocus(focused);
          remember();
        }
      });
  });
  window.addEventListener('resize', () => {
    cancelAnimationFrame(frame);
    const saved = anchor;
    const focusOwner = saved?.focus ? area(saved.node).owner : undefined;
    const focusScroll = focusOwner?.scrollTop;
    // WebKit can deliver the last wheel scroll after resize. Include that
    // movement, while excluding the native clamp when the transcript shrinks.
    const pendingScroll = saved?.scroller.matches('#chat-messages')
      ? saved.scroller.scrollTop -
        Math.min(
          saved.scrollTop,
          Math.max(
            0,
            saved.scroller.scrollHeight - saved.scroller.clientHeight,
          ),
        )
      : 0;
    const restore = () => {
      if (
        saved &&
        saved.hash === location.hash &&
        saved.node.isConnected &&
        saved.node.checkVisibility() &&
        root()?.contains(saved.node) &&
        document.activeElement === saved.active
      ) {
        if (saved.focus && document.activeElement === saved.node) {
          // A scroll after resize can start a new reading position while the
          // old control still owns keyboard focus. Do not pull it back into view.
          // Native zoom and viewport clamping are not new reading choices.
          if (
            !focusOwner ||
            saved.pixelRatio !== devicePixelRatio ||
            focusOwner.scrollTop ===
              Math.min(
                focusScroll!,
                Math.max(0, focusOwner.scrollHeight - focusOwner.clientHeight),
              ) ||
            visible(saved.node)
          )
            revealFocus(saved.node);
        } else {
          const { owner, top, bottom } = area(saved.node);
          const rect = saved.node.getBoundingClientRect();
          const previousOffset = saved.offset - pendingScroll;
          const offset =
            previousOffset < 0
              ? (previousOffset * rect.height) / saved.height
              : Math.min(
                  previousOffset,
                  Math.max(0, bottom - top - Math.min(rect.height, 44)),
                );
          owner.scrollTop += rect.top - top - offset;
        }
      }
    };
    frame = requestAnimationFrame(() => {
      frame = 0;
      viewport = `${innerWidth}:${innerHeight}`;
      restore();
      remember();
      // WebKit can reveal an old focused input after the first resize frame.
      // Keep the reader's anchor through that native adjustment; input cancels it.
      if (saved && !saved.focus)
        frame = requestAnimationFrame(() => {
          frame = 0;
          restore();
          remember();
        });
    });
  });
}
