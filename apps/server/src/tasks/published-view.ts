import { CollectionError } from '@omniweaver/collector-engine';
import type { TaskService } from './service.ts';
import type { TableService } from '../tables/service.ts';
import { readServicePage, servicePageQuery } from './service-page.ts';

// A stale tab must neither switch to another workflow nor receive results
// after its binding has been paused, withdrawn or replaced.
export async function readPublishedView(
  tasks: Pick<TaskService, 'publications'> | undefined,
  tables: TableService | undefined,
  raw: unknown,
) {
  if (!tasks || !tables) throw new CollectionError('TASK_UNAVAILABLE');
  const query = servicePageQuery.parse(raw);
  function current() {
    const item = tasks!
      .publications()
      .find((entry) => entry.name === query.name);
    if (!item?.page) throw new CollectionError('TASK_SERVICE_NOT_FOUND');
    if (item.release !== query.release)
      throw new CollectionError('TASK_REVISION_CONFLICT');
    return item;
  }
  const result = await readServicePage(tables, current(), query);
  current();
  return result;
}

// Resolve peers from one installed bundle; a same-named external publication
// can never inherit a button. The browser pins these release IDs on open.
export async function publishedDetail(
  tasks: Pick<TaskService, 'publications' | 'listBundles'>,
  item: ReturnType<TaskService['publications']>[number],
) {
  const actions = item.page?.actions;
  if (!actions?.length || item.paused || item.unavailableDependencies?.length)
    return { item };
  const { items } = await tasks.listBundles({ names: [item.name] });
  const group = items.find((candidate) =>
    candidate.members.some(
      (member) => member.release === item.release && member.name === item.name,
    ),
  );
  const active = tasks.publications();
  if (!group || !active.some((member) => member.release === item.release))
    throw new CollectionError('TASK_REVISION_CONFLICT');
  const pageActions = group.members.flatMap((member) => {
    if (!actions.includes(member.name)) return [];
    const target = active.find(
      (service) =>
        service.name === member.name && service.release === member.release,
    );
    return target && target.target !== 'source'
      ? [{ name: member.name, release: member.release }]
      : [];
  });
  return { item, pageActions };
}
