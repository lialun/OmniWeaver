import './theme';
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
void import('./main');
