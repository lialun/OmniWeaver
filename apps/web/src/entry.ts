import './theme';
import './startup.css';
import { topicHref } from './topic-location';

// Existing shared reading links enter the same workbench as topic navigation.
const url = new URL(location.href);
const readerTopic = url.searchParams.get('reader');
if (
  readerTopic &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(readerTopic)
) {
  url.searchParams.delete('reader');
  url.hash = topicHref(readerTopic, new URLSearchParams(url.hash.slice(1)));
  history.replaceState(null, '', url);
}
const startup = document.querySelector<HTMLElement>('[data-startup]');
let english = false;
try {
  english = localStorage.getItem('ui_language') === 'en';
} catch {
  // Startup recovery must also work when browser storage is unavailable.
}
if (startup) {
  document.documentElement.lang = english ? 'en' : 'zh-CN';
  startup.querySelector('[data-startup-message]')!.textContent = english
    ? 'Opening your workspace…'
    : '正在打开工作台…';
  startup.querySelector('[data-startup-hint]')!.textContent = english
    ? 'If this takes too long, refresh the page to try again.'
    : '若长时间没有打开，请刷新页面重试。';
}
void import('./main').catch((error: unknown) => {
  // Do not replace a mounted workbench or discard input after it has started.
  if (!startup?.isConnected) throw error;
  const ownsFocus =
    document.activeElement === document.body ||
    startup.contains(document.activeElement);
  const heading = startup.querySelector('h1')!;
  heading.textContent = english
    ? 'Could not open the workspace'
    : '暂时无法打开工作台';
  heading.tabIndex = -1;
  const message = startup.querySelector('[data-startup-message]')!;
  message.setAttribute('role', 'alert');
  message.textContent = english
    ? 'The page could not load. Check your connection and reload to try again.'
    : '页面未能加载。请确认网络连接后重新加载。';
  startup.querySelector('[data-startup-hint]')!.textContent = english
    ? 'Your saved data is retained.'
    : '已保存的数据仍会保留。';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = english ? 'Reload' : '重新加载';
  retry.addEventListener('click', () => location.reload());
  startup.append(retry);
  if (ownsFocus) heading.focus({ preventScroll: true });
});
