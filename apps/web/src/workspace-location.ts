/** Object details and their optional topic origin share one bookmarkable location. */
import { topicLocation } from './topic-location';
const id = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
type Workspace = 'tasks' | 'sources' | 'research';
export function workspaceLocation(page: Workspace, hash = location.hash) {
  const match = new RegExp(
    '^#' + page + '(?:/(' + id + '))?(?:\\?(.*))?$',
    'i',
  ).exec(hash);
  if (!match) return undefined;
  const query = new URLSearchParams(match[2]);
  const run = query.get('run');
  const parent = query.get('from');
  return {
    id: match[1],
    runId:
      match[1] && run && new RegExp('^' + id + '$', 'i').test(run)
        ? run
        : undefined,
    parent: parent && topicLocation(parent) ? parent : undefined,
    view: query.get('view') ?? undefined,
  };
}
export function workspaceHref(
  page: Workspace,
  objectId?: string,
  runId?: string,
  parent?: string,
  view?: string,
) {
  const query = new URLSearchParams();
  if (objectId && runId) query.set('run', runId);
  if (parent && topicLocation(parent)) query.set('from', parent);
  if (objectId && view) query.set('view', view);
  return (
    '#' +
    page +
    (objectId ? '/' + encodeURIComponent(objectId) : '') +
    (query.size ? '?' + query.toString() : '')
  );
}
