import { activeLanguage } from './i18n';
import type { FlowEdge } from './flow-canvas';
import type { WorkflowSummary } from './workflow-map';
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
export interface ConnectionTable {
  id: string;
  title: string;
  publisherTaskId?: string;
}
export interface ConnectionTopic {
  id: string;
  name: string;
  taskIds: string[];
  views?: { id: string; title: string; tableId: string }[];
}
export interface WorkflowConnection extends FlowEdge {
  tableIds: string[];
  triggered: boolean;
}
type ConnectionWorkflow = Pick<WorkflowSummary, 'id' | 'onTable' | 'dataFlow'> &
  Partial<Pick<WorkflowSummary, 'enabled' | 'lastRun' | 'scope'>>;

export function crossesPlatformBoundary(
  producer: Pick<ConnectionWorkflow, 'scope'> | undefined,
  consumer: Pick<ConnectionWorkflow, 'scope'> | undefined,
) {
  return (producer?.scope === 'platform') !== (consumer?.scope === 'platform');
}
export interface WorkflowProjection {
  workflowIds: string[];
  publisherIds: string[];
  edges: WorkflowConnection[];
}
export const workflowInputs = (
  task: Pick<WorkflowSummary, 'onTable' | 'dataFlow'>,
) => [
  ...new Set([
    ...(task.dataFlow?.inputs ?? []),
    ...(task.onTable ? [task.onTable.tableId] : []),
  ]),
];
export const workflowOutputs = (
  task: Pick<WorkflowSummary, 'id' | 'dataFlow'>,
  tables: ConnectionTable[],
) => [
  ...new Set([
    ...(task.dataFlow?.outputs ?? []),
    ...tables
      .filter((table) => table.publisherTaskId === task.id)
      .map((table) => table.id),
  ]),
];

/** Business declarations describe handoffs; permissions alone cannot establish a data dependency. */
export function workflowConnections(
  tasks: ConnectionWorkflow[],
  tables: ConnectionTable[],
): WorkflowConnection[] {
  const result: WorkflowConnection[] = [];
  for (const consumer of tasks) {
    const inputs = workflowInputs(consumer);
    for (const producer of tasks) {
      if (producer.id === consumer.id) continue;
      const datasets =
        consumer.dataFlow?.datasetInputs?.filter(
          (source) => source.taskId === producer.id,
        ) ?? [];
      if (datasets.length)
        result.push({
          from: producer.id,
          to: consumer.id,
          tableIds: [],
          triggered: false,
          tentative: true,
          details: datasets.map((source) => ({
            label: tr('读取结果集', 'Reads dataset'),
            value:
              (source.title ?? source.dataset) +
              tr(' · 不自动触发', ' · does not trigger a run'),
          })),
          label:
            tr('读取结果集 · ', 'Reads dataset · ') +
            datasets
              .map((source) => source.title ?? source.dataset)
              .join(' / '),
        });
      const shared = workflowOutputs(producer, tables).filter((id) =>
        inputs.includes(id),
      );
      for (const triggered of [true, false]) {
        const ids = shared.filter(
          (id) => (consumer.onTable?.tableId === id) === triggered,
        );
        if (!ids.length) continue;
        const names = ids.map(
          (id) => tables.find((t) => t.id === id)?.title ?? id,
        );
        result.push({
          from: producer.id,
          to: consumer.id,
          tableIds: ids,
          triggered,
          label:
            (triggered ? '' : tr('读取 · ', 'Reads · ')) + names.join(' / '),
          tentative: !triggered,
          details: [
            ...names.map((name) => ({
              label: triggered
                ? tr('变化触发', 'Change trigger')
                : tr('读取数据', 'Reads data'),
              value:
                name +
                (triggered
                  ? tr(
                      ' · 表变化触发；执行受自动运行开关控制',
                      ' · table changes trigger runs, subject to the automatic-run setting',
                    )
                  : tr(' · 不自动触发', ' · does not trigger a run')),
            })),
            ...(triggered && consumer.dataFlow?.inputDescription
              ? [
                  {
                    label: tr('输入说明', 'Input purpose'),
                    value: consumer.dataFlow.inputDescription,
                  },
                ]
              : []),
          ],
          active: Boolean(
            triggered &&
            consumer.enabled &&
            consumer.lastRun?.status === 'running' &&
            consumer.lastRun.trigger !== 'manual',
          ),
        });
      }
    }
  }
  const connections = new Map<string, WorkflowConnection>();
  for (const edge of result.sort(
    (a, b) => Number(b.triggered) - Number(a.triggered),
  )) {
    const key = edge.from + '>' + edge.to,
      previous = connections.get(key);
    if (!previous)
      connections.set(key, { ...edge, tableIds: [...edge.tableIds] });
    else {
      previous.label += ' · ' + edge.label;
      previous.details = [...(previous.details ?? []), ...(edge.details ?? [])];
      previous.tableIds = [
        ...new Set([...previous.tableIds, ...edge.tableIds]),
      ];
      previous.triggered ||= edge.triggered;
      previous.tentative = !previous.triggered;
      previous.active ||= edge.active;
    }
  }
  return [...connections.values()];
}

/** Collapse a writer's display shortcut only when a later writer of the same table
 * is reachable through real triggers. Read links and cycles cannot establish a final writer. */
export function contentWriterIds(
  producerIds: string[],
  edges: WorkflowConnection[],
): Set<string> {
  const successors = new Map<string, string[]>();
  for (const edge of edges) {
    if (!edge.triggered) continue;
    successors.set(edge.from, [...(successors.get(edge.from) ?? []), edge.to]);
  }
  const reachable = (from: string, to: string) => {
    const pending = [...(successors.get(from) ?? [])],
      seen = new Set([from]);
    while (pending.length) {
      const id = pending.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(...(successors.get(id) ?? []));
    }
    return false;
  };
  return new Set(
    producerIds.filter(
      (id) =>
        !producerIds.some(
          (other) =>
            other !== id && reachable(id, other) && !reachable(other, id),
        ),
    ),
  );
}

/** A topic keeps its own tasks and required trigger ancestors, never unrelated readers. */
export function projectTopicWorkflows(
  tasks: ConnectionWorkflow[],
  tables: ConnectionTable[],
  topic: ConnectionTopic,
  platform = false,
): WorkflowProjection {
  const scopedTasks = tasks.filter((task) => (task.scope === 'platform') === platform);
  const taskIds = new Set(scopedTasks.map((task) => task.id));
  const disabled = new Set(
    tasks.filter((task) => task.enabled === false).map((task) => task.id),
  );
  const selected = new Set(topic.taskIds.filter((id) => taskIds.has(id)));
  const publisherIds = new Set<string>();
  for (const view of topic.views ?? []) {
    if (
      tasks.some(
        (task) =>
          selected.has(task.id) &&
          workflowOutputs(task, tables).includes(view.tableId),
      )
    )
      continue;
    const publisher = tables.find(
      (table) => table.id === view.tableId,
    )?.publisherTaskId;
    for (const task of scopedTasks)
      if (
        publisher
          ? task.id === publisher
          : workflowOutputs(task, tables).includes(view.tableId)
      ) {
        selected.add(task.id);
        publisherIds.add(task.id);
      }
  }
  const edges = workflowConnections(scopedTasks, tables).filter(
    (edge) => edge.triggered && !disabled.has(edge.to),
  );
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of edges)
      if (selected.has(edge.to) && !selected.has(edge.from)) {
        selected.add(edge.from);
        changed = true;
      }
  }
  return {
    workflowIds: [...selected],
    publisherIds: [...publisherIds],
    edges: edges.filter(
      (edge) => selected.has(edge.from) && selected.has(edge.to),
    ),
  };
}
