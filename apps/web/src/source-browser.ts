/** Show the identifying host without credentials or a long feed path. */
export function sourceHostname(url: string) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** One keyboard entry for the source inventory; browsing never opens a source. */
export function mountSourceBrowser(list: HTMLElement) {
  // Firefox otherwise adds a separate Tab stop for the scrollable list itself.
  list.tabIndex = -1;
  const help = document.getElementById('source-list-help')!;
  let entry = '';
  let typed = '';
  let typedAt = 0;
  const choices = () => [
    ...list.querySelectorAll<HTMLButtonElement>('.source-card'),
  ];
  const selected = (cards: HTMLButtonElement[]) =>
    cards.find((card) => card.getAttribute('aria-selected') === 'true');
  const setEntry = (target?: HTMLButtonElement) => {
    if (target) entry = target.dataset.source!;
    for (const card of choices()) {
      const tabIndex = card === target ? 0 : -1;
      if (card.tabIndex !== tabIndex) card.tabIndex = tabIndex;
    }
  };
  const sync = (preferred?: string) => {
    const cards = choices();
    list.setAttribute('role', cards.length ? 'listbox' : 'region');
    help.hidden = !cards.length;
    if (cards.length) {
      list.setAttribute('aria-describedby', help.id);
      list.setAttribute('aria-orientation', 'vertical');
    } else {
      list.removeAttribute('aria-describedby');
      list.removeAttribute('aria-orientation');
    }
    const active = document.activeElement;
    const focused =
      active instanceof HTMLButtonElement && cards.includes(active)
        ? active
        : undefined;
    setEntry(
      cards.find((card) => card.dataset.source === preferred) ??
        focused ??
        selected(cards) ??
        cards.find((card) => card.dataset.source === entry) ??
        cards[0],
    );
  };
  list.addEventListener('focusin', (event) => {
    const card = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '.source-card',
    );
    if (card) setEntry(card);
  });
  list.addEventListener('focusout', (event) => {
    if (!list.contains(event.relatedTarget as Node | null)) {
      const cards = choices();
      setEntry(
        selected(cards) ??
          cards.find((card) => card.dataset.source === entry) ??
          cards[0],
      );
      typed = '';
    }
  });
  list.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing)
      return;
    const card = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '.source-card',
    );
    if (!card) return;
    const cards = choices();
    const index = cards.indexOf(card);
    let target: HTMLButtonElement | undefined;
    if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      typed = '';
      target =
        cards[
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? cards.length - 1
              : Math.max(
                  0,
                  Math.min(
                    cards.length - 1,
                    index + (event.key === 'ArrowDown' ? 1 : -1),
                  ),
                )
        ];
    } else if (event.key.length === 1 && event.key !== ' ') {
      const now = Date.now();
      typed =
        now - typedAt > 700
          ? event.key.toLocaleLowerCase()
          : typed + event.key.toLocaleLowerCase();
      typedAt = now;
      const prefix = [...typed].every((char) => char === typed[0])
        ? typed[0]
        : typed;
      const start = prefix.length === 1 ? index + 1 : index;
      for (let offset = 0; offset < cards.length; offset++) {
        const choice = cards[(start + offset) % cards.length];
        if (
          choice
            .querySelector('h3')!
            .textContent!.trim()
            .toLocaleLowerCase()
            .startsWith(prefix)
        ) {
          target = choice;
          break;
        }
      }
    } else return;
    event.preventDefault();
    if (!target) return;
    setEntry(target);
    target.focus();
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  sync();
  return sync;
}
