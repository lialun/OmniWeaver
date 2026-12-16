/** Reading state is local to a topic; both the workspace and shared reader use it. */
export interface TopicReadingContext {
  state(): URLSearchParams;
  navigate(state: URLSearchParams, replace?: boolean): void;
  openOriginal?(id: string, trigger: HTMLElement, signal: AbortSignal): Promise<void>;
}

export interface TopicReadingSurface {
  show(): Promise<void>;
  dispose(): void;
}

export function topicLocation(hash = location.hash) {
  const match = /^#topic\/([a-f0-9-]{36})(?:\?(.*))?$/i.exec(hash);
  return match
    ? { id: match[1], state: new URLSearchParams(match[2]) }
    : undefined;
}

export function topicHref(id: string, state = new URLSearchParams()) {
  const query = state.toString();
  return '#topic/' + encodeURIComponent(id) + (query ? '?' + query : '');
}
