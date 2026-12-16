import type { TableService } from '../tables/service.ts';
import type { TopicService } from './service.ts';
import { CollectionError } from '@omniweaver/collector-engine';

const xml = (value: string) => value
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
  .replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[character]!);

const text = (value: unknown) => typeof value === 'string' ? value : '';

export async function topicRss(
  topics: TopicService,
  tables: TableService,
  topicId: string,
  viewId: string,
  readerUrl: URL,
) {
  const topic = await topics.get(topicId);
  const view = topic.views.find(entry => entry.id === viewId);
  if (!view) throw new CollectionError('TOPIC_NOT_FOUND', '此专题没有该阅读视图。');
  const { date: recentField, recentHours } = view.reader ?? {};
  const { items } = await tables.rows({
    tableId: view.tableId, where: view.where, limit: 50,
    requiredField: view.requiredField, orderBy: view.orderBy,
    ...(recentField && recentHours && { since: {
      field: recentField, value: new Date(Date.now() - recentHours * 3_600_000).toISOString(),
    } }),
  }, view.itemField);
  const [title, ...fields] = view.fields;
  readerUrl.searchParams.set('reader', topic.id);
  readerUrl.hash = new URLSearchParams({ view: view.id }).toString();
  const description = view.reader?.summary ?? fields.find(field =>
    field.format !== 'metadata' && field.format !== 'date' && field.key !== view.reader?.original,
  )?.key;
  const date = view.reader?.date ?? fields.find(field => field.format === 'date')?.key;
  const entries = items.flatMap(({ key, value }) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const row = value as Record<string, unknown>;
    const name = text(row[title.key]);
    if (!name) return [];
    const item = text(row[view.reader?.identity ?? '']) || key;
    const fallback = new URL(readerUrl);
    fallback.hash = new URLSearchParams({ view: view.id, item }).toString();
    let link = fallback.href;
    const original = text(row[view.reader?.original ?? '']);
    if (URL.canParse(original)) {
      const candidate = new URL(original);
      if (['http:', 'https:'].includes(candidate.protocol) && !candidate.username && !candidate.password)
        link = candidate.href;
    }
    const dateText = text(row[date ?? '']).trim();
    // RSS requires a clock and zone; a calendar date supplies neither.
    const stamp = /^\d{4}-\d{2}-\d{2}$/.test(dateText)
      ? NaN
      : Date.parse(dateText);
    return [`<item><title>${xml(name)}</title><description>${xml(text(row[description ?? '']))}</description>
<link>${xml(link)}</link><guid isPermaLink="false">${xml(topic.id + '/' + view.id + '/' + item)}</guid>
${Number.isFinite(stamp) ? `<pubDate>${new Date(stamp).toUTCString()}</pubDate>` : ''}</item>`];
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>${xml(topic.name + ' · ' + view.title)}</title>
<link>${xml(readerUrl.href)}</link><description>${xml(topic.objective || topic.name)}</description>
${entries.join('\n')}
</channel></rss>`;
}
