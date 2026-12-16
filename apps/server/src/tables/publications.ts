import { CollectionError } from '@omniweaver/collector-engine';
import type { SqlSession } from '../persistence/database.ts';
import type { TaskDefinition } from '../tasks/contracts.ts';

export async function lockWorkflowBindings(tx: SqlSession) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext('workflow-bindings'))");
}

export function canPublish(nodes: TaskDefinition['nodes'], table: string) {
  return nodes.some(
    (node) =>
      node.tools.some((tool) =>
        ['table_rows_put', 'table_rows_apply', 'table_rows_commit'].includes(
          tool,
        ),
      ) &&
      node.tables?.some(({ id, access }) => id === table && access !== 'read'),
  );
}

export async function validatePublications(tx: SqlSession) {
  const { rows } = await tx.query(`SELECT id,definition->>'enabled' AS enabled,
    definition->'onTable'->>'tableId' AS input, definition->'nodes' AS nodes
    FROM processing_tasks`);
  const tasks = new Map(rows.map((task) => [String(task.id), task]));
  const { rows: tables } =
    await tx.query(`SELECT id,definition->>'publisherTaskId' AS publisher
    FROM data_tables WHERE definition ? 'publisherTaskId'`);
  const publishers = new Map(
    tables.map((table) => [
      String(table.id),
      String(table.publisher).toLowerCase(),
    ]),
  );
  const upstream = new Map<string, string>();
  for (const [id, task] of tasks) {
    const publisher = publishers.get(String(task.input));
    if (!publisher || task.enabled !== 'true') continue;
    const producer = tasks.get(publisher);
    if (producer?.enabled !== 'true')
      throw new CollectionError(
        'TABLE_UPSTREAM_UNAVAILABLE',
        `工作流 ${id} 正在订阅「${String(task.input)}」。请先启用发布任务或暂停此订阅。`,
      );
    const nodes = producer.nodes as TaskDefinition['nodes'];
    if (!canPublish(nodes, String(task.input)))
      throw new CollectionError(
        'TABLE_UPSTREAM_UNAVAILABLE',
        `工作流 ${id} 正在订阅「${String(task.input)}」，发布任务必须保留具备写入权限的步骤。`,
      );
    upstream.set(id, publisher);
  }
  const checked = new Set<string>();
  for (const id of upstream.keys()) {
    const path = new Set<string>();
    let current: string | undefined = id;
    while (current && !checked.has(current)) {
      if (path.has(current))
        throw new CollectionError(
          'TABLE_PUBLICATION_CYCLE',
          '发布产物和订阅之间存在循环依赖。',
        );
      path.add(current);
      current = upstream.get(current);
    }
    for (const part of path) checked.add(part);
  }
}
