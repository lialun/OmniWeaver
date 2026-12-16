import {validatePageActions} from '../tasks/service-page.ts';
import {withdrawnPackages} from './withdrawn-packages.ts';
import type {TablePlan} from '../tasks/bundle-tables.ts';
import {prepareTable,writeTable} from '../tables/service.ts';
import type { BundleRecord,BundleWrite } from '../tasks/bundles.ts';
import { publishedService } from '../tasks/services.ts';
import { isDeepStrictEqual } from 'node:util';
import { nextCalendarTime } from '../tasks/schedule.ts';
import { randomUUID } from 'node:crypto';
import { CollectionError, failureCodeOf } from '@omniweaver/collector-engine';
import type { Database, SqlSession } from './database.ts';
import type {
  ProcessingTask,
  TaskDefinition,
  TaskResult,
  TaskRun,
  TaskRunSummary,
  TaskSummary,
  CollectionEvent,
  TableEvent,
} from '../tasks/contracts.ts';
import type { JsonValue } from '@omniweaver/runtime';
import { createTaskDataStore } from '../tasks/data.ts';
import { withoutAssetReferences, type PreserveAssetReferences } from './asset-references.ts';
import {
  canPublish,
  lockWorkflowBindings,
  validatePublications,
} from '../tables/publications.ts';
// Business rows are not part of an application's release identity. Only
// table definitions and workflow revisions invalidate a reviewed release.
const bundleSnapshot = `manifest || jsonb_build_object('tableRevisions',
  COALESCE((SELECT jsonb_object_agg(t.id,t.revision) FROM data_tables t
    WHERE t.id IN (SELECT jsonb_array_elements_text(manifest->'tableIds'))),'{}'::jsonb)) AS manifest`;
const iso = (v: unknown) => new Date(v as string | Date).toISOString();
// Use the durable failure itself as the event and the existing unique task
// request as its receipt. No replay queue or copied diagnostic text.
const pendingFailure = `FROM collection_runs failed
  WHERE failed.status='failed' AND failed.finished_at>=t.failure_since
    AND (coalesce(jsonb_array_length(t.definition->'onSourceFailure'->'sourceIds'),0)=0
      OR (t.definition->'onSourceFailure'->'sourceIds') ? failed.source_id::text)
    AND NOT EXISTS(SELECT FROM processing_runs pr WHERE pr.task_id=t.id AND pr.request_id=failed.id)`;
const collectionScopeFilter = `FROM collection_changes c
  WHERE c.sequence > $1::bigint AND ($2::bigint IS NULL OR c.sequence <= $2)
    AND (cardinality($3::uuid[]) = 0 OR c.source_id = ANY($3::uuid[]))
    AND c.content_kind = ANY($4::text[]) AND (NOT $5::boolean OR c.is_new)
    AND ($6::timestamptz IS NULL OR EXISTS (
      SELECT 1 FROM collected_items i WHERE i.id = c.item_id AND i.first_seen_at >= $6
    ))
    AND ($8::timestamptz IS NULL OR c.created_at >= $8)`;
const collectionFilter = `${collectionScopeFilter}
    AND NOT EXISTS (SELECT 1 FROM collection_priority_receipts p
      WHERE p.task_id=$9::uuid AND p.sequence=c.sequence)`;
const backlogLimit = 1_000;
const collectionPruneBatchSize = 20_000;
function sequenceOrder(a: Record<string, unknown>, b: Record<string, unknown>) {
  const left = BigInt(String(a.sequence)),
    right = BigInt(String(b.sequence));
  return left < right ? -1 : left > right ? 1 : 0;
}
async function acknowledgePriority(tx: SqlSession, run: TaskRun) {
  await tx.query(
    `INSERT INTO collection_priority_receipts(task_id,sequence)
     SELECT $1,c.sequence FROM collection_changes c WHERE c.sequence=ANY($2::bigint[])
     ON CONFLICT DO NOTHING`,
    [run.taskId, run.collectionEvent!.changes.map(({ sequence }) => sequence)],
  );
}
function collectionScope(definition?: TaskDefinition) {
  const trigger = definition?.onCollection;
  if (!trigger) return undefined;
  return JSON.stringify([
    [...new Set(trigger.sourceIds ?? [])].sort(),
    [...new Set(trigger.contentKinds ?? ['document'])].sort(),
    trigger.onlyNew ?? false,
  ]);
}
/** Widening a subscription must not skip work already waiting at its cursor. */
function expandsCollectionScope(
  previous: TaskDefinition,
  next: TaskDefinition,
) {
  const before = previous.onCollection,
    after = next.onCollection;
  if (!before || !after) return false;
  const sources = after.sourceIds ?? [];
  return (
    (!sources.length ||
      (before.sourceIds.length > 0 &&
        before.sourceIds.every((id) => sources.includes(id)))) &&
    (before.contentKinds ?? ['document']).every((kind) =>
      (after.contentKinds ?? ['document']).includes(kind),
    ) &&
    (!after.onlyNew || Boolean(before.onlyNew))
  );
}
function sameTableScope(left: TaskDefinition, right: TaskDefinition) {
  return isDeepStrictEqual(tableScope(left),tableScope(right));
}
function tableScope(definition: TaskDefinition) {
  const trigger = definition?.onTable;
  return trigger
    ? {
        tableId:trigger.tableId,
        operations:[...new Set(trigger.operations ?? ['put', 'delete'])].sort(),
        where:trigger.where,
      }
    : undefined;
}
/** Recheck async authoring validation while holding workflow-bindings. */
async function validateDatasetInputs(tx: SqlSession, definition: TaskDefinition) {
  const references = definition.dataFlow?.datasetInputs ?? [];
  if (!references.length) return;
  const { rows } = await tx.query(
    "SELECT id,definition->'datasets' AS datasets FROM processing_tasks WHERE id=ANY($1::uuid[])",
    [[...new Set(references.map(({ taskId }) => taskId))]],
  );
  const producers = new Map(
    rows.map((row) => [
      String(row.id),
      new Set(
        ((row.datasets as TaskDefinition['datasets'] | null) ?? [])
          .map((dataset) => dataset.name),
      ),
    ]),
  );
  if (
    references.some((ref) =>
      !producers.get(ref.taskId.toLowerCase())?.has(ref.dataset),
    )
  )
    throw new CollectionError(
      'TASK_DEFINITION_INVALID',
      '输入结果集必须属于现有工作流并已声明。',
    );
}

/** Current definitions and already admitted snapshots both own their inputs. */
async function assertDatasetsReleased(
  tx: SqlSession,
  taskId: string,
  datasets?: string[],
) {
  const reference = `EXISTS (SELECT 1 FROM jsonb_array_elements(
    COALESCE(definition->'dataFlow'->'datasetInputs','[]'::jsonb)) ref
    WHERE lower(ref->>'taskId')=$1::text
      AND ($2::text[] IS NULL OR ref->>'dataset'=ANY($2::text[])))`;
  const [consumer] = (
    await tx.query(
      `SELECT definition->>'name' AS name,false AS active FROM processing_tasks
       WHERE id<>$1::uuid AND ${reference}
       UNION ALL
       SELECT definition->>'name' AS name,true AS active FROM processing_runs
       WHERE status='running' AND ${reference} LIMIT 1`,
      [taskId, datasets ?? null],
    )
  ).rows;
  if (consumer)
    throw new CollectionError(
      'TASK_WORKFLOW_IN_USE',
      consumer.active
        ? `活动运行「${String(consumer.name)}」仍在读取此结果集，请等待运行结束。`
        : `此工作流的结果集仍被「${String(consumer.name)}」引用，请先迁移数据并解除引用。`,
    );
}
const task = (r: Record<string, unknown>): ProcessingTask => ({
  id: String(r.id),
  revision: Number(r.revision),
  definition: r.definition as TaskDefinition,
  nextRunAt: iso(r.next_run_at),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
  collectionCursor: String(r.collection_cursor ?? '0'),
  tableCursor: String(r.table_cursor ?? '0'),
});
// Failure handling and crash recovery use the exact admitted definition.
// A missing entry in an explicit schedule yields SQL NULL (no next run).
const retryDelay = `CASE WHEN retry_attempt < (
    SELECT COALESCE(jsonb_array_length(t.definition->'retryMinutes'),2)
    FROM processing_tasks t WHERE t.id=processing_runs.task_id
  ) THEN (COALESCE(definition->'retryMinutes','[5,25]'::jsonb)->>retry_attempt)::integer * interval '1 minute'
  END`;
const retryLimit = (value:unknown) => value==null ? {} : {retryLimit:Number(value)};
const run = (r: Record<string, unknown>): TaskRun => ({
  id: String(r.id),
  taskId: String(r.task_id),
  revision: Number(r.revision),
  definition: r.definition as TaskDefinition,
  requestId: String(r.request_id),
  ...(r.retry_of_run_id ? { retryOfRunId: String(r.retry_of_run_id) } : {}),
  ...retryLimit((r.definition as TaskDefinition).retryMinutes?.length),
  retryAttempt: Number(r.retry_attempt ?? 0),
  retryAt: r.retry_at ? iso(r.retry_at) : null,
  trigger: r.trigger as TaskRun['trigger'],
  itemFailures: Number(r.item_failures ?? 0),
  collectionEvent: (r.collection_event ?? null) as CollectionEvent | null,
  tableEvent: (r.table_event ?? null) as TableEvent | null,
  scheduleEvent: (r.schedule_event ?? null) as TaskRun['scheduleEvent'],
  status: r.status as TaskRun['status'],
  input: r.input as JsonValue,
  steps: r.steps as TaskRun['steps'],
  errorCode: r.error_code as string | null,
  startedAt: iso(r.started_at),
  finishedAt: r.finished_at ? iso(r.finished_at) : null,
});
const result = (r: Record<string, unknown>): TaskResult => ({
  id: String(r.id),
  runId: String(r.run_id),
  taskId: String(r.task_id),
  nodeId: String(r.node_id),
  key: String(r.key),
  title: String(r.title),
  content: r.content as JsonValue,
  createdAt: iso(r.created_at),
});
// Market installs share one existing transaction across prepared applications.
function writeIn<T>(db: Database, tx: SqlSession | undefined, fn:(session:SqlSession)=>Promise<T>) {
  return tx ? fn(tx) : db.transaction(fn);
}

export function createTaskStore(db: Database, pruneBatchSize = collectionPruneBatchSize, preserveReferences: PreserveAssetReferences = withoutAssetReferences,
  topicsEnabled: () => boolean = () => true) {
  let collectionPrunedThrough = '0';
  let collectionScopeRevision = 0;
  function resetCollectionPruning() {
    collectionPrunedThrough = '0';
    collectionScopeRevision++;
  }
  async function bundleFor(tx: SqlSession, id: string) {
    const [row] = (
      await tx.query(
        "SELECT manifest->>'bundle' AS bundle FROM application_packages WHERE id=$1",
        ['workflow:' + id],
      )
    ).rows;
    return row?.bundle;
  }

  // An explicit withdrawal reserves the original name for that workflow.
  // A detached member belongs to its whole bundle, never a single-package install.
  async function withdrawnWorkflow(tx: SqlSession, name: string) {
    const { rows } = await tx.query(
      `SELECT id, manifest->'withdrawn' AS receipt FROM application_packages
       WHERE (id LIKE 'workflow:%' AND manifest ? 'withdrawn' AND manifest->>'name'=$1)
          OR (id LIKE 'withdrawn:%' AND manifest->'members' ? $1) LIMIT 2`,
      [name],
    );
    if (rows.some(row => String(row.id).startsWith('withdrawn:')))
      throw new CollectionError('APPLICATION_MEMBER_BOUND','请使用原组合包恢复整个应用。');
    if (!rows.length) return undefined;
    const receipt = rows[0].receipt as {
      revision: number;
      service: NonNullable<TaskDefinition['service']>;
    };
    if (rows.length !== 1 || !Number.isSafeInteger(receipt?.revision) || receipt?.service?.name !== name)
      throw new CollectionError('APPLICATION_BASE_MISSING');
    return {
      taskId: String(rows[0].id).slice('workflow:'.length),
      revision: receipt.revision,
      service: receipt.service,
    };
  }

  // Both single edits and multi-workflow installs use exactly the same
  // cursor, binding, publication and revision checks under one transaction.
  async function writeDefinition(
    tx: SqlSession,
    entry: BundleWrite,
    bundle?: string,
  ) {
    const { id, definition, revision, resumeFromRunId, packageBase } = entry;
    const owner = await bundleFor(tx, id);
    if (packageBase && (!bundle || revision === undefined)) {
      const prior = await withdrawnWorkflow(tx, packageBase.service!.name);
      if (prior && (id !== prior.taskId || revision !== prior.revision))
        throw new CollectionError('TASK_REVISION_CONFLICT');
    }
    if (owner && owner !== bundle) {
      const previous = (
        await tx.query('SELECT definition FROM processing_tasks WHERE id=$1', [
          id,
        ])
      ).rows[0]?.definition as TaskDefinition | undefined;
      if (
        packageBase ||
        !definition.service ||
        !previous?.service ||
        definition.service.name !== previous.service.name ||
        !!definition.service.paused !== !!previous.service.paused ||
        definition.service.version !== previous.service.version
      )
        throw new CollectionError(
          'APPLICATION_MEMBER_BOUND',
          '请通过所属应用统一启停、升级或撤下。',
        );
    }
    // A single edit must preserve both incoming and outgoing page bindings.
    // Group writes have already validated the entire next definition set.
    if (!bundle && (owner || definition.service?.page?.actions?.length)) {
      const peers = owner ? (await tx.query(
        `SELECT jsonb_build_object('service',t.definition->'service') AS definition
         FROM application_packages p JOIN processing_tasks t
         ON p.manifest->'members'->>(t.definition->'service'->>'name')=t.id::text
         WHERE p.id=$1 AND t.id<>$2`, ['bundle:'+owner,id],
      )).rows.map(row=>row.definition as TaskDefinition) : [];
      validatePageActions([definition,...peers]);
    }
    // Check only this member's owned tables. An invalid legacy publisher must
    // not prevent unrelated edits, pausing the package or removing it.
    if (owner && (!bundle || (definition.service && !definition.service.paused))) {
      const { rows } = await tx.query(
        `SELECT t.id FROM data_tables t JOIN application_packages p
           ON p.manifest->'tableIds' ? t.id
         WHERE p.id=$1 AND lower(t.definition->>'publisherTaskId')=$2`,
        ['bundle:' + owner, id.toLowerCase()],
      );
      if (rows.some(table => !canPublish(definition.nodes, String(table.id))))
        throw new CollectionError(
          'TABLE_UPSTREAM_UNAVAILABLE',
          '组合应用的发布任务需要保留对应表的写入工具和授权。',
        );
    }
    if (
      definition.service &&
      (
        await tx.query(
          "SELECT id FROM processing_tasks WHERE id<>$1 AND definition->'service'->>'name'=$2 LIMIT 1",
          [id, definition.service.name],
        )
      ).rows.length
    )
      throw new CollectionError(
        'TASK_SERVICE_CONFLICT',
        '业务工具名已使用，请查看已发布服务。',
      );
    async function publishBase() {
      if (!packageBase) return;
      const key = 'workflow:' + id;
      await tx.query(
        `INSERT INTO application_packages(id,manifest,modules) VALUES ($1,$2::jsonb,$3::jsonb)
             ON CONFLICT(id) DO UPDATE SET manifest=EXCLUDED.manifest,modules=EXCLUDED.modules`,
        [
          key,
          JSON.stringify({
            id: key,
            name: packageBase.service!.name,
            version: packageBase.service!.version,
            bundle,
          }),
          JSON.stringify({ definition: packageBase }),
        ],
      );
    }
    const encoded = JSON.stringify(definition);
    const nextScope = collectionScope(definition);
    if (revision === undefined) {
      const {
        rows: [row],
      } = await tx.query(
        `WITH watermark AS (${
          definition.onCollection
            ? 'SELECT value FROM collection_change_clock WHERE id=1 FOR SHARE'
            : 'SELECT 0::bigint AS value'
        })
             INSERT INTO processing_tasks(id,definition,collection_cursor,table_cursor,next_run_at)
             SELECT $1,$2::jsonb,value,(SELECT value FROM data_change_clock WHERE id=1),COALESCE($3::timestamptz,clock_timestamp())
             FROM watermark RETURNING *`,
        [
          id,
          encoded,
          definition.onSchedule
            ? nextCalendarTime(definition.onSchedule, new Date())
            : null,
        ],
      );
      await validateDatasetInputs(tx, definition);
      if (!bundle) await validatePublications(tx);
      await publishBase();
      return { row, scopeChanged: nextScope !== undefined };
    }
    const {
      rows: [previous],
    } = await tx.query(
      'SELECT definition,collection_cursor FROM processing_tasks WHERE id=$1 AND revision=$2 FOR UPDATE',
      [id, revision],
    );
    if (!previous) return undefined;
    let resumeCursor: string | null = null;
    if (resumeFromRunId) {
      const [checkpoint] = (
        await tx.query(
          `SELECT collection_event->>'after' AS cursor FROM processing_runs
             WHERE id=$1 AND task_id=$2 AND collection_event IS NOT NULL`,
          [resumeFromRunId, id],
        )
      ).rows;
      if (!definition.onCollection || !checkpoint?.cursor)
        throw new CollectionError(
          'TASK_TRIGGER_INVALID',
          '恢复位置必须来自此工作流的采集事件运行。',
        );
      resumeCursor = String(checkpoint.cursor);
      if (BigInt(resumeCursor) > BigInt(String(previous.collection_cursor)))
        throw new CollectionError(
          'TASK_TRIGGER_INVALID',
          '恢复位置不能跳过当前待处理事件。',
        );
    }
    const scopeChanged =
      collectionScope(previous.definition as TaskDefinition) !== nextScope;
    const expands =
      scopeChanged &&
      expandsCollectionScope(previous.definition as TaskDefinition, definition);
    if (
      (expands || resumeFromRunId) &&
      (
        await tx.query(
          "SELECT id FROM processing_runs WHERE task_id=$1 AND status='running' LIMIT 1",
          [id],
        )
      ).rows.length
    )
      throw new CollectionError(
        'TASK_BUSY',
        '请等待当前运行结束，再扩展采集订阅范围。',
      );
    const resetCollectionScope = scopeChanged && !expands;
    const tableScopeChanged = !sameTableScope(
      previous.definition as TaskDefinition,
      definition,
    );
    const since =
      resumeCursor ??
      (resetCollectionScope && nextScope !== undefined
        ? (
            await tx.query(
              'SELECT value FROM collection_change_clock WHERE id=1 FOR SHARE',
            )
          ).rows[0].value
        : null);
    const {
      rows: [row],
    } = await tx.query(
      `UPDATE processing_tasks SET
             failure_since=CASE WHEN (definition->'onSourceFailure') IS DISTINCT FROM ($2::jsonb->'onSourceFailure')
               OR (definition->'enabled') IS DISTINCT FROM ($2::jsonb->'enabled')
               OR (definition->'service'->'paused') IS DISTINCT FROM ($2::jsonb->'service'->'paused')
               THEN clock_timestamp() ELSE failure_since END,
             collection_cursor=COALESCE($5::bigint,collection_cursor),
             table_cursor=CASE WHEN $6 THEN (SELECT value FROM data_change_clock WHERE id=1) ELSE table_cursor END,
             definition=$2::jsonb,revision=revision+1,updated_at=clock_timestamp(),next_run_at=CASE WHEN $7 THEN COALESCE($8::timestamptz,next_run_at) ELSE clock_timestamp()+$4*interval '1 second' END
           WHERE id=$1 AND revision=$3 RETURNING *`,
      [
        id,
        encoded,
        revision,
        // Event subscriptions check new input; only interval tasks wait a period.
        definition.onCollection || definition.onTable
          ? 0
          : definition.intervalSeconds,
        since,
        tableScopeChanged,
        Boolean(definition.onSchedule),
        definition.onSchedule &&
        (!isDeepStrictEqual(
          (previous.definition as TaskDefinition).onSchedule,
          definition.onSchedule,
        ) ||
          (!(previous.definition as TaskDefinition).enabled &&
            definition.enabled))
          ? nextCalendarTime(definition.onSchedule, new Date())
          : null,
      ],
    );
    const nextRetryLimit=definition.retryMinutes?.length ?? 2;
    if (nextRetryLimit < ((previous.definition as TaskDefinition).retryMinutes?.length ?? 2))
      await tx.query(
        'UPDATE processing_runs SET retry_at=NULL WHERE task_id=$1 AND retry_at IS NOT NULL AND retry_attempt>=$2',
        [id,nextRetryLimit],
      );
    if (tableScopeChanged)
      await tx.query('DELETE FROM table_priority_receipts WHERE task_id=$1', [
        id,
      ]);
    await validateDatasetInputs(tx, definition);
    const declared = new Set(
      definition.datasets.map((dataset) => dataset.name),
    );
    const removed = ((previous.definition as TaskDefinition).datasets ?? [])
      .map((dataset) => dataset.name)
      .filter((name) => !declared.has(name));
    if (removed.length) await assertDatasetsReleased(tx, id, removed);
    if (!bundle) await validatePublications(tx);
    if (row && !bundle && entry.removedService) {
      // Only the publication withdrawal action supplies this metadata. An
      // ordinary manual service has no original row, so the update is a no-op.
      await tx.query(
        `UPDATE application_packages SET manifest=manifest || jsonb_build_object('withdrawn',$2::jsonb)
           WHERE id=$1 AND manifest->>'name'=$3 AND NOT (manifest ? 'bundle')
           AND NOT (manifest ? 'withdrawn')`,
        ['workflow:' + id, JSON.stringify({revision:Number(row.revision),service:entry.removedService}), entry.removedService.name],
      );
    }
    if (row) await publishBase();
    return { row, scopeChanged: scopeChanged || Boolean(resumeFromRunId) };
  }
  return {
    ...withdrawnPackages(db),
    data: createTaskDataStore(db, preserveReferences),
    async publishedServices() {
      // Keep the catalog independent of code size, secrets, task history and inputs.
      const { rows } = await db.query(`SELECT id, revision,
        jsonb_build_object('name',definition->'name','service',definition->'service','appSettings',definition->'appSettings',
          'enabled',definition->'enabled','onSchedule',definition ? 'onSchedule','onTable',definition ? 'onTable',
          'inputSchema',definition->'inputSchema','onCollection',definition ? 'onCollection','onSourceFailure',definition ? 'onSourceFailure','nodes',(
          SELECT jsonb_agg(jsonb_build_object('id',n->'id','tools',n->'tools',
            'httpAuthConnectionIds',n->'httpAuthConnectionIds','tables',n->'tables',
            'browserSourceIds',n->'browserSourceIds',
            'outputSchema',CASE WHEN n->>'id'=definition->'service'->>'outputNode' THEN n->'outputSchema' END))
          FROM jsonb_array_elements(definition->'nodes') n)) AS contract
        FROM processing_tasks WHERE definition ? 'service' ORDER BY id`);
      return rows.map((row) =>
        publishedService(
          String(row.id),
          Number(row.revision),
          row.contract as TaskDefinition,
        ),
      );
    },
    async list() {
      const topics = topicsEnabled();
      return (
        await db.query(
          `SELECT t.id,t.revision,t.definition->>'scope' AS scope,t.definition->>'name' AS name,t.definition->>'description' AS description,
            (t.definition->>'enabled')::boolean AS enabled,jsonb_array_length(t.definition->'nodes') AS node_count,
            (t.definition->>'intervalSeconds')::integer AS interval_seconds,t.definition->'onCollection' AS on_collection,
            t.definition->'onSourceFailure' AS on_failure,t.definition->'onTable' AS on_table,t.definition->'onSchedule' AS on_schedule,t.definition->'dataFlow' AS data_flow,t.next_run_at,t.updated_at,
            r.retry_limit AS run_retry_limit,a.retry_limit AS auto_retry_limit,r.id AS run_id,r.status AS run_status,r.trigger AS run_trigger,r.error_code AS run_error_code,
            a.id AS auto_id,a.status AS auto_status,a.trigger AS auto_trigger,a.error_code AS auto_error_code,a.started_at AS auto_started_at,r.retry_at AS run_retry_at,r.retry_attempt AS run_retry_attempt,r.retry_of_run_id AS run_retry_of_run_id,a.retry_at AS auto_retry_at,a.retry_attempt AS auto_retry_attempt,r.item_failures AS run_item_failures,r.started_at AS run_started_at,
            ${topics ? 'topic.id AS topic_id,topic.name AS topic_name' : 'NULL AS topic_id,NULL AS topic_name'}
          FROM processing_tasks t
          ${
            topics
              ? `LEFT JOIN topic_tasks link ON link.task_id=t.id
          LEFT JOIN topics topic ON topic.id=link.topic_id`
              : ''
          }
          LEFT JOIN LATERAL (SELECT id,status,started_at,item_failures,trigger,error_code,retry_at,retry_attempt,retry_of_run_id,jsonb_array_length(definition->'retryMinutes') AS retry_limit FROM processing_runs WHERE task_id=t.id ORDER BY started_at DESC LIMIT 1) r ON true
          LEFT JOIN LATERAL (SELECT id,status,trigger,error_code,started_at,retry_at,retry_attempt,jsonb_array_length(definition->'retryMinutes') AS retry_limit FROM processing_runs WHERE task_id=t.id AND trigger<>'manual' ORDER BY started_at DESC LIMIT 1) a ON true
          ORDER BY t.updated_at DESC`,
        )
      ).rows.map((r): TaskSummary => ({
        id: String(r.id),
        revision: Number(r.revision),
        name: String(r.name),
        ...(r.scope ? { scope: r.scope as TaskDefinition['scope'] } : {}),
        ...(r.topic_id
          ? { topic: { id: String(r.topic_id), name: String(r.topic_name) } }
          : {}),
        ...(r.on_schedule
          ? { onSchedule: r.on_schedule as TaskDefinition['onSchedule'] }
          : {}),
        description: String(r.description),
        ...(r.data_flow
          ? { dataFlow: r.data_flow as TaskDefinition['dataFlow'] }
          : {}),
        lastAutomaticRun: r.auto_id
          ? {
              id: String(r.auto_id),
              status: r.auto_status as TaskRun['status'],
              trigger: r.auto_trigger as TaskRun['trigger'],
              errorCode: r.auto_error_code ? String(r.auto_error_code) : null,
              startedAt: iso(r.auto_started_at),
              retryAt: r.auto_retry_at ? iso(r.auto_retry_at) : null,
              ...retryLimit(r.auto_retry_limit),
              retryAttempt: Number(r.auto_retry_attempt ?? 0),
            }
          : null,
        enabled: Boolean(r.enabled),
        nodeCount: Number(r.node_count),
        intervalSeconds: Number(r.interval_seconds),
        nextRunAt: iso(r.next_run_at),
        updatedAt: iso(r.updated_at),
        ...(r.on_collection
          ? { onCollection: r.on_collection as TaskDefinition['onCollection'] }
          : {}),
        ...(r.on_failure
          ? {
              onSourceFailure:
                r.on_failure as TaskDefinition['onSourceFailure'],
            }
          : {}),
        ...(r.on_table
          ? { onTable: r.on_table as TaskDefinition['onTable'] }
          : {}),
        lastRun: r.run_id
          ? {
              id: String(r.run_id),
              retryAt: r.run_retry_at ? iso(r.run_retry_at) : null,
              ...retryLimit(r.run_retry_limit),
              retryAttempt: Number(r.run_retry_attempt ?? 0),
              ...(r.run_retry_of_run_id
                ? { retryOfRunId: String(r.run_retry_of_run_id) }
                : {}),
              status: r.run_status as TaskRun['status'],
              trigger: r.run_trigger as TaskRun['trigger'],
              errorCode: r.run_error_code ? String(r.run_error_code) : null,
              ...(Number(r.run_item_failures)
                ? { itemFailures: Number(r.run_item_failures) }
                : {}),
              startedAt: iso(r.run_started_at),
            }
          : null,
      }));
    },
    async get(id: string) {
      const r = (
        await db.query('SELECT * FROM processing_tasks WHERE id=$1', [id])
      ).rows[0];
      return r ? task(r) : undefined;
    },
    // Match install review against the saved original, never a locally edited
    // version. Project only metadata for the requested directory page.
    async packageVersions(keys: string[]) {
      const versions = new Map<string, {name: string | null; version: string | null; member: boolean}>();
      if (!keys.length) return versions;
      const {rows} = await db.query(
        `SELECT id, modules->'definition'->'service'->>'name' AS name,
          CASE WHEN id LIKE 'bundle:%' THEN manifest->>'version'
               ELSE modules->'definition'->'service'->>'version' END AS version,
          manifest->>'bundle' AS member
          FROM application_packages WHERE id=ANY($1::text[])`,
        [keys],
      );
      for (const row of rows) versions.set(String(row.id), {
        name: typeof row.name === 'string' ? row.name : null,
        version: typeof row.version === 'string' ? row.version : null,
        member: Boolean(row.member),
      });
      return versions;
    },
    withdrawnWorkflow: (name: string) => withdrawnWorkflow(db, name),
    async packageBase(id: string) {
      const [row] = (
        await db.query(
          "SELECT modules->'definition' AS definition FROM application_packages WHERE id=$1",
          ['workflow:' + id],
        )
      ).rows;
      return row?.definition as TaskDefinition | undefined;
    },
    async save(
      id: string,
      definition: TaskDefinition,
      revision?: number,
      resumeFromRunId?: string,
      packageBase?: TaskDefinition,
      removedService?: TaskDefinition['service'],
      transaction?: SqlSession,
      topic?: import('../tasks/contracts.ts').TopicBinding,
    ) {
      const result = await writeIn(db, transaction, async (tx) => {
        await lockWorkflowBindings(tx);
        if (topic) {
          if (!topicsEnabled()) throw new CollectionError('APPLICATION_DISABLED');
          const changed = await tx.query(
            'UPDATE topics SET revision=revision+1, updated_at=clock_timestamp() WHERE id=$1 AND revision=$2 RETURNING id',
            [topic.id,topic.revision],
          );
          if (!changed.rows.length) throw new CollectionError('TOPIC_REVISION_CONFLICT');
        }
        const written = await writeDefinition(tx, {
          id,
          definition,
          revision,
          resumeFromRunId,
          packageBase,
          removedService,
        });
        if (topic) {
          if (!written?.row) throw new CollectionError('TASK_REVISION_CONFLICT');
          const linked = await tx.query(
            `INSERT INTO topic_tasks(topic_id,task_id,position)
             SELECT $1,$2,COALESCE(MAX(position)+1,0) FROM topic_tasks
             WHERE topic_id=$1 HAVING COUNT(*)<50 RETURNING task_id`,
            [topic.id,id],
          );
          if (!linked.rows.length) throw new CollectionError('TOPIC_REFERENCE_INVALID');
        }
        return written;
      });
      if (result?.scopeChanged) resetCollectionPruning();
      return result?.row ? task(result.row) : undefined;
    },
    async bundleTableDefinitions(id: string | undefined, ids: string[]) {
      const [row] = (
        await db.query(
          "SELECT modules->'tables' AS tables FROM application_packages WHERE id=$1",
          [id ?? null],
        )
      ).rows;
      const original = (row?.tables ?? {}) as Record<string, unknown>;
      const live = new Map(
        (
          await db.query(
            'SELECT id,revision,definition FROM data_tables WHERE id=ANY($1::text[])',
            [ids],
          )
        ).rows.map((t) => [
          String(t.id),
          { revision: Number(t.revision), definition: t.definition },
        ]),
      );
      return { original, live };
    },
    async bundles(key?: string, names?: string[], offset = 0, limit = 51) {
      const { rows } = await db.query(
        `SELECT ${bundleSnapshot} FROM application_packages WHERE id LIKE 'bundle:%' AND ($1::text IS NULL OR id=$1)
          AND ($2::text[] IS NULL OR manifest->'members' ?| $2::text[]) ORDER BY id OFFSET $3 LIMIT $4`,
        [key ? 'bundle:' + key : null, names ?? null, offset, limit],
      );
      return rows.map((row) => row.manifest as BundleRecord);
    },
    async withdrawnBundle(key: string) {
      const {rows} = await db.query(
        `SELECT ${bundleSnapshot} FROM application_packages WHERE id=$1`, ['withdrawn:' + key],
      );
      const saved = rows[0]?.manifest as BundleRecord | undefined;
      if (saved && (!saved.withdrawn || saved.id !== 'withdrawn:' + key))
        throw new CollectionError('APPLICATION_BASE_MISSING');
      return saved;
    },
    async saveBundle(
      previous: BundleRecord | undefined,
      next: BundleRecord | undefined,
      entries: BundleWrite[],
      tables?: TablePlan[],
      transaction?: SqlSession,
    ) {
      const key = next?.key ?? previous!.key;
      const id = 'bundle:' + key;
      const prepared = tables
        ?.filter((t) => t.changed)
        .sort((a, b) => a.definition.id.localeCompare(b.definition.id))
        .map((t) => {
          const { publisher, ...fields } = t.definition;
          const publisherTaskId = publisher
            ? next?.members[publisher]
            : undefined;
          if (publisher && !publisherTaskId)
            throw new CollectionError('TABLE_UPSTREAM_UNAVAILABLE');
          return {
            table: prepareTable({
              ...fields,
              ...(publisherTaskId ? { publisherTaskId } : {}),
            }),
            revision: t.revision,
          };
        });
      const saved = await writeIn(db, transaction, async (tx) => {
        await lockWorkflowBindings(tx);
        const inactive = 'withdrawn:' + key;
        const {rows} = await tx.query(
          `SELECT ${bundleSnapshot} FROM application_packages WHERE id IN ($1,$2) FOR UPDATE`,
          [id,inactive],
        );
        if (rows.length > 1 || !isDeepStrictEqual(rows[0]?.manifest, previous))
          throw new CollectionError('TASK_REVISION_CONFLICT');
        const results: ProcessingTask[] = [];
        for (const entry of entries) {
          const result = await writeDefinition(tx, entry, key);
          if (!result?.row) throw new CollectionError('TASK_REVISION_CONFLICT');
          results.push(task(result.row));
          if (!next)
            await tx.query(
              "UPDATE application_packages SET manifest=manifest-'bundle' WHERE id=$1",
              ['workflow:' + entry.id],
            );
        }
        const tableRevisions = { ...previous?.tableRevisions };
        for (const entry of prepared ?? []) {
          const result = await writeTable(tx, entry.table, entry.revision);
          tableRevisions[result.id] = result.revision;
        }
        await validatePublications(tx);
        if (next && tables) {
          const baseline = Object.fromEntries(
            tables.map((t) => [t.incoming.id, t.incoming]),
          );
          await tx.query(
            `INSERT INTO application_packages(id,manifest,modules) VALUES($1,$2::jsonb,$3::jsonb)
          ON CONFLICT(id) DO UPDATE SET manifest=EXCLUDED.manifest,modules=EXCLUDED.modules`,
            [id, JSON.stringify(next), JSON.stringify({ tables: baseline })],
          );
          if (previous?.withdrawn)
            await tx.query('DELETE FROM application_packages WHERE id=$1', [inactive]);
        } else if (!next && previous) {
          // Move the baseline out of the active namespace so independent
          // table use and task deletion stay possible after withdrawal.
          const withdrawn = {
            revisions:Object.fromEntries(results.map(task=>[task.id,task.revision])),
            services:Object.fromEntries(entries.map(entry=>[entry.removedService!.name,entry.removedService!])),
            tables:tableRevisions,
          };
          await tx.query('UPDATE application_packages SET id=$2,manifest=$3::jsonb WHERE id=$1',
            [id,inactive,JSON.stringify({...previous,id:inactive,withdrawn})]);
        }
        return { tasks: results, tableRevisions };
      });
      resetCollectionPruning();
      return saved;
    },
    async delete(id: string, revision: number) {
      await db.transaction(async (tx) => {
        await lockWorkflowBindings(tx);
        const current = await tx.query(
          'SELECT revision FROM processing_tasks WHERE id=$1 FOR UPDATE',
          [id],
        );
        if (!current.rows.length) throw new CollectionError('TASK_NOT_FOUND');
        if (Number(current.rows[0].revision) !== revision)
          throw new CollectionError('TASK_REVISION_CONFLICT');
        if (await bundleFor(tx, id))
          throw new CollectionError(
            'APPLICATION_MEMBER_BOUND',
            '请先从应用管理撤下整个应用。',
          );
        // Disabled apps retain their references. Skip a check only if the
        // optional tables are physically absent in a bare installation.
        const [storage] = (
          await tx.query(
            "SELECT to_regclass('public.topics') AS topics, to_regclass('public.topic_tasks') AS links",
          )
        ).rows;
        // An action may refer to an older release without a topic_tasks link.
        const [linked] =
          storage.topics || storage.links
            ? (
                await tx.query(
                  `SELECT topics.name FROM topic_tasks
          JOIN topics ON topics.id=topic_tasks.topic_id WHERE task_id=$1
          UNION ALL
          SELECT name FROM topics WHERE EXISTS (
            SELECT 1 FROM jsonb_array_elements(page->'actions') AS action
            WHERE split_part(action->>'release', ':', 1) = ($1::uuid)::text
          ) LIMIT 1`,
                  [id],
                )
              ).rows
            : [];
        if (linked)
          throw new CollectionError(
            'TOPIC_WORKFLOW_IN_USE',
            `此工作流用于专题「${String(linked.name)}」，请先解除关联。`,
          );
        const [product] = (
          await tx.query(
            "SELECT id FROM data_tables WHERE lower(definition->>'publisherTaskId')=$1 LIMIT 1",
            [id],
          )
        ).rows;
        if (product)
          throw new CollectionError(
            'TABLE_UPSTREAM_UNAVAILABLE',
            `请先为产物「${String(product.id)}」更换或解除发布任务。`,
          );
        await assertDatasetsReleased(tx, id);
        const deleted = await tx.query(
          'DELETE FROM processing_tasks WHERE id=$1 AND revision=$2 RETURNING id',
          [id, revision],
        );
        if (!deleted.rows.length)
          throw new CollectionError('TASK_REVISION_CONFLICT');
        await tx.query('DELETE FROM application_packages WHERE id=$1', [
          'workflow:' + id,
        ]);
      });
      resetCollectionPruning();
    },
    async nextFailure(id: string, revision: number) {
      const [row] = (
        await db.query(
          `SELECT event.* FROM processing_tasks t CROSS JOIN LATERAL (
        SELECT failed.id,failed.source_id,failed.error ${pendingFailure} ORDER BY failed.finished_at,failed.id LIMIT 1
      ) event WHERE t.id=$1 AND t.revision=$2 AND t.definition ? 'onSourceFailure'
        AND t.definition->>'enabled'='true'`,
          [id, revision],
        )
      ).rows;
      if (!row) return;
      return {
        sourceId: String(row.source_id),
        sourceRunId: String(row.id),
        failureCode: failureCodeOf(String(row.error)) ?? 'COLLECTION_FAILED',
      };
    },
    async due(readyOnly = false, collection = true, inactive: string[] = [], accounts = true,
      access?: {dynamic:readonly string[];models:boolean}) {
      // Fast checks locate candidate events, never acknowledge them. A
      // periodic complete scan still rotates empty/gated subscribers and
      // advances through irrelevant changes via the normal claim logic.
      const ready = readyOnly
        ? `(
        (t.definition ? 'onTable' AND EXISTS (
          SELECT FROM data_changes c WHERE c.sequence>t.table_cursor
            AND c.table_id=t.definition->'onTable'->>'tableId'
            AND (NOT (t.definition->'onTable' ? 'where') OR c.value @> (t.definition->'onTable'->'where'))
            AND COALESCE(t.definition->'onTable'->'operations','["put","delete"]'::jsonb) ? c.operation
            AND NOT EXISTS (SELECT FROM table_priority_receipts p WHERE p.task_id=t.id AND p.sequence=c.sequence)))
        ${
          collection
            ? `OR (t.definition ? 'onCollection' AND EXISTS (
          SELECT FROM collection_changes c WHERE c.sequence>t.collection_cursor
            AND (coalesce(jsonb_array_length(t.definition->'onCollection'->'sourceIds'),0)=0
              OR c.source_id=ANY(ARRAY(SELECT jsonb_array_elements_text(t.definition->'onCollection'->'sourceIds')::uuid)))
            AND COALESCE(t.definition->'onCollection'->'contentKinds','["document"]'::jsonb) ? c.content_kind
            AND (coalesce(t.definition->'onCollection'->>'onlyNew','false')<>'true' OR c.is_new)
            AND NOT EXISTS (SELECT FROM collection_priority_receipts p WHERE p.task_id=t.id AND p.sequence=c.sequence)))`
            : ''
        }
        OR (NOT(t.definition ? 'onTable' OR t.definition ? 'onCollection') AND t.next_run_at<=statement_timestamp())
      )`
        : `(t.definition ? 'onTable' OR t.definition ? 'onCollection' OR t.next_run_at<=statement_timestamp())`;
      // Retry readiness admits a task; it must not give that task permanent
      // priority over other subscribers. Rotate by the last automatic admission
      // and empty-scan deferral, without shifting a calendar's next occurrence.
      return (
        await db.query(
          `SELECT t.* FROM processing_tasks t
           LEFT JOIN LATERAL (
             SELECT started_at FROM processing_runs WHERE task_id=t.id AND trigger<>'manual'
             ORDER BY started_at DESC,id DESC LIMIT 1
           ) a ON true
           WHERE t.definition->>'enabled'='true' AND
           COALESCE(t.definition->'service'->>'paused','false')<>'true' AND
           ${collection ? '' : `NOT (t.definition ? 'onCollection' OR t.definition ? 'onSourceFailure')
             AND (t.definition->'service'->>'target') IS DISTINCT FROM 'source'
             AND NOT EXISTS (
               SELECT FROM jsonb_array_elements(t.definition->'nodes') n
               WHERE jsonb_array_length(n->'browserSourceIds') > 0) AND`}
           ${!access || access.models ? '' : `NOT EXISTS (
             SELECT FROM jsonb_array_elements(t.definition->'nodes') n
             WHERE n ? 'modelCall') AND`}
           ${!access ? '' : `NOT EXISTS (
             SELECT FROM jsonb_array_elements(t.definition->'nodes') n
             CROSS JOIN LATERAL jsonb_array_elements_text(n->'tools') g(name)
             WHERE strpos(g.name,'__')>0 AND g.name <> ALL($${inactive.length?2:1}::text[])) AND`}
           ${accounts ? '' : `NOT EXISTS (
             SELECT FROM jsonb_array_elements(t.definition->'nodes') n
             WHERE jsonb_array_length(n->'httpAuthConnectionIds') > 0) AND`}
           ${
             inactive.length
               ? `NOT EXISTS (
             SELECT FROM jsonb_array_elements(t.definition->'nodes') n
             WHERE (n->'tools') ?| $1::text[]) AND`
               : ''
           }
           ((CASE WHEN t.definition ? 'onSourceFailure' THEN ${collection ? `EXISTS(SELECT 1 ${pendingFailure})` : 'false'} ELSE ${ready} END)
             OR EXISTS(SELECT 1 FROM processing_runs r WHERE r.task_id=t.id AND r.retry_at<=statement_timestamp()))
           ORDER BY CASE WHEN t.definition ? 'onSchedule' AND t.next_run_at<=clock_timestamp() THEN 0 ELSE 1 END,
             GREATEST(COALESCE(a.started_at,t.created_at),
               CASE WHEN t.definition ? 'onTable' OR t.definition ? 'onCollection' OR t.next_run_at<=clock_timestamp() THEN t.next_run_at END),
             t.next_run_at,t.id LIMIT 20`,
          [...(inactive.length?[inactive]:[]),...(access?[access.dynamic]:[])],
        )
      ).rows.map(task);
    },
    async retryDue(taskId: string) {
      const row = (
        await db.query(
          `SELECT r.*,
        (SELECT trigger FROM processing_runs WHERE task_id=r.task_id ORDER BY started_at DESC,id DESC LIMIT 1) AS latest_trigger
        FROM processing_runs r JOIN processing_tasks t ON t.id=r.task_id
        WHERE r.task_id=$1 AND t.definition->>'enabled'='true' AND r.retry_at<=clock_timestamp()
        ORDER BY r.retry_at,r.id LIMIT 1`,
          [taskId],
        )
      ).rows[0];
      return row
        ? { run: run(row), prefer: row.latest_trigger !== 'retry' }
        : null;
    },
    async cancelRetry(runId: string) {
      return (
        (
          await db.query(
            'UPDATE processing_runs SET retry_at=NULL WHERE id=$1 AND retry_at IS NOT NULL RETURNING id',
            [runId],
          )
        ).rows.length > 0
      );
    },
    async defer(id: string, seconds: number) {
      await db.query(
        `UPDATE processing_tasks SET next_run_at=clock_timestamp()+$2*interval '1 second' WHERE id=$1`,
        [id, seconds],
      );
    },
    async pruneChanges(collection = true) {
      const pruned = await db.transaction(async (tx) => {
        // Keep cleanup and subscription scope edits in one binding order.
        await lockWorkflowBindings(tx);
        await tx.query(`DELETE FROM data_changes WHERE sequence <= COALESCE(
          (SELECT min(table_cursor) FROM processing_tasks WHERE definition ? 'onTable'),
          (SELECT value FROM data_change_clock WHERE id=1))`);
        if (!collection) return;
        await tx.query(`DELETE FROM collection_changes WHERE sequence <= COALESCE(
          (SELECT min(collection_cursor) FROM processing_tasks WHERE definition ? 'onCollection'),
          (SELECT value FROM collection_change_clock WHERE id=1))`);
        const revision = collectionScopeRevision;
        // Materialize the bounded deletion keys as an array. DELETE ... USING
        // can otherwise hash/scan the entire retained history for a small batch.
        const {
          rows: [checked],
        } = await tx.query(
          `WITH subscribers AS MATERIALIZED (
             SELECT collection_cursor,
               ARRAY(SELECT jsonb_array_elements_text(COALESCE(definition->'onCollection'->'sourceIds','[]'::jsonb))::uuid) AS source_ids,
               ARRAY(SELECT jsonb_array_elements_text(COALESCE(definition->'onCollection'->'contentKinds','["document"]'::jsonb))) AS content_kinds,
               COALESCE((definition->'onCollection'->>'onlyNew')::boolean, false) AS only_new
             FROM processing_tasks WHERE definition ? 'onCollection'
           ), batch AS MATERIALIZED (
             SELECT sequence, source_id, content_kind, is_new FROM collection_changes
             WHERE sequence > $1::bigint ORDER BY sequence LIMIT $2
           ), removed AS (
             DELETE FROM collection_changes c WHERE c.sequence=ANY(ARRAY(
               SELECT b.sequence FROM batch b WHERE NOT EXISTS (
                 SELECT 1 FROM subscribers s WHERE s.collection_cursor < b.sequence
                   AND b.content_kind=ANY(s.content_kinds)
                   AND (cardinality(s.source_ids)=0 OR b.source_id=ANY(s.source_ids))
                   AND (NOT s.only_new OR b.is_new)
               )))
           ) SELECT max(sequence)::text AS through FROM batch`,
          [collectionPrunedThrough, pruneBatchSize],
        );
        return { revision, through: checked.through };
      });
      if (pruned?.revision === collectionScopeRevision) {
        // Advance the in-memory scan only after the deletion has committed.
        collectionPrunedThrough = pruned.through ? String(pruned.through) : '0';
      }
    },
    async serviceHistory(
      taskId: string,
      name: string,
      sourceId: string | undefined,
      offset: number,
      limit: number,
    ) {
      const { rows } = await db.query(
        `SELECT id,revision,status,trigger,started_at,finished_at FROM processing_runs
        WHERE task_id=$1 AND definition->'service'->>'name'=$2
        AND ($3::text IS NULL OR (trigger IN ('manual','source_failure','retry') AND definition->'service'->>'target'='source' AND lower(input->>'sourceId')=$3))
        ORDER BY started_at DESC,id DESC OFFSET $4 LIMIT $5`,
        [taskId, name, sourceId ?? null, offset, limit + 1],
      );
      return {
        taskId,
        items: rows.slice(0, limit).map((row) => ({
          runId: String(row.id),
          revision: Number(row.revision),
          status: String(row.status),
          trigger: String(row.trigger),
          startedAt: iso(row.started_at),
          finishedAt: row.finished_at ? iso(row.finished_at) : null,
        })),
        nextOffset: rows.length > limit ? offset + limit : null,
      };
    },
    async findRequest(taskId: string, requestId: string) {
      const r = (
        await db.query(
          'SELECT * FROM processing_runs WHERE task_id=$1 AND request_id=$2',
          [taskId, requestId],
        )
      ).rows[0];
      return r ? run(r) : undefined;
    },
    async insertRun(
      r: TaskRun,
      calendarClaim?: { dueAt: string; nextAt: string },
    ) {
      return preserveReferences([r.input, r.steps, r.tableEvent], () =>
        db.transaction(async (tx) => {
          if (calendarClaim) {
            const moved = await tx.query(
              'UPDATE processing_tasks SET next_run_at=$4::timestamptz WHERE id=$1 AND revision=$2 AND next_run_at=$3::timestamptz AND next_run_at<=clock_timestamp() RETURNING id',
              [r.taskId, r.revision, calendarClaim.dueAt, calendarClaim.nextAt],
            );
            if (!moved.rows.length)
              throw new CollectionError(
                'TASK_BUSY',
                '此日历计划已变更或已被其他运行领取，请重新读取。',
              );
          }
          // Schedule advancement belongs to the admission transaction too. A
          // failed write must not leave a running snapshot with no executor or
          // acknowledge events that the caller could not start processing.
          if (r.trigger !== 'retry' && !r.definition.onSchedule) {
            await tx.query(
              `UPDATE processing_tasks SET next_run_at=clock_timestamp()+$2*interval '1 second' WHERE id=$1`,
              [
                r.taskId,
                r.definition.onCollection ||
                r.definition.onTable ||
                r.definition.onSourceFailure
                  ? 0
                  : r.definition.intervalSeconds,
              ],
            );
          }
          if (r.retryOfRunId) {
            const claimed = await tx.query(
              `UPDATE processing_runs SET retry_at=NULL
            WHERE id=$1 AND task_id=$2 AND ($3::boolean=false OR (retry_at<=clock_timestamp() AND retry_attempt<2)) RETURNING id`,
              [r.retryOfRunId, r.taskId, r.trigger === 'retry'],
            );
            if (!claimed.rows.length)
              throw new CollectionError(
                'TASK_BUSY',
                '该次重试已被领取或取消。',
              );
          }
          await tx.query(
            `INSERT INTO processing_runs(id,task_id,revision,definition,request_id,trigger,input,steps,collection_event,table_event,schedule_event,retry_of_run_id,retry_attempt) VALUES($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13)`,
            [
              r.id,
              r.taskId,
              r.revision,
              JSON.stringify(r.definition),
              r.requestId,
              r.trigger,
              JSON.stringify(r.input),
              JSON.stringify(r.steps),
              r.collectionEvent ? JSON.stringify(r.collectionEvent) : null,
              r.tableEvent ? JSON.stringify(r.tableEvent) : null,
              r.scheduleEvent ? JSON.stringify(r.scheduleEvent) : null,
              r.retryOfRunId ?? null,
              r.retryAttempt ?? 0,
            ],
          );
          // A committed run snapshot owns this attempt. Failure never blocks later batches.
          if (!r.retryOfRunId) {
            const current = (
              await tx.query(
                'SELECT definition FROM processing_tasks WHERE id=$1 FOR UPDATE',
                [r.taskId],
              )
            ).rows[0]?.definition as TaskDefinition | undefined;
            if (
              r.collectionEvent &&
              !r.collectionEvent.selection &&
              current &&
              collectionScope(current) === collectionScope(r.definition)
            ) {
              if (r.collectionEvent.priority) await acknowledgePriority(tx, r);
              else
                await tx.query(
                  'UPDATE processing_tasks SET collection_cursor=GREATEST(collection_cursor,$2::bigint) WHERE id=$1',
                  [r.taskId, r.collectionEvent.through],
                );
            }
            if (
              r.tableEvent &&
              current &&
              sameTableScope(current, r.definition)
            ) {
              if (r.tableEvent.priority)
                await tx.query(
                  `INSERT INTO table_priority_receipts(task_id,sequence)
              SELECT $1,sequence FROM data_changes WHERE sequence=ANY($2::bigint[]) ON CONFLICT DO NOTHING`,
                  [r.taskId, r.tableEvent.changes.map((c) => c.sequence)],
                );
              else {
                await tx.query(
                  'UPDATE processing_tasks SET table_cursor=GREATEST(table_cursor,$2::bigint) WHERE id=$1',
                  [r.taskId, r.tableEvent.through],
                );
                await tx.query(
                  'DELETE FROM table_priority_receipts WHERE task_id=$1 AND sequence<=$2::bigint',
                  [r.taskId, r.tableEvent.through],
                );
              }
            }
          }
          return r;
        }),
      );
    },
    async getRun(id: string) {
      const r = (
        await db.query('SELECT * FROM processing_runs WHERE id=$1', [id])
      ).rows[0];
      return r ? run(r) : undefined;
    },
    async runs(id: string) {
      return (
        await db.query(
          `SELECT id,task_id,revision,status,trigger,error_code,started_at,finished_at,item_failures,retry_of_run_id,retry_attempt,retry_at,jsonb_array_length(definition->'retryMinutes') AS retry_limit FROM processing_runs WHERE task_id=$1 ORDER BY started_at DESC LIMIT 20`,
          [id],
        )
      ).rows.map((r): TaskRunSummary => ({
        id: String(r.id),
        taskId: String(r.task_id),
        revision: Number(r.revision),
        status: r.status as TaskRun['status'],
        ...(Number(r.item_failures)
          ? { itemFailures: Number(r.item_failures) }
          : {}),
        trigger: r.trigger as TaskRun['trigger'],
        errorCode: r.error_code as string | null,
        startedAt: iso(r.started_at),
        finishedAt: r.finished_at ? iso(r.finished_at) : null,
        ...(r.retry_of_run_id
          ? { retryOfRunId: String(r.retry_of_run_id) }
          : {}),
        ...retryLimit(r.retry_limit),
        retryAttempt: Number(r.retry_attempt ?? 0),
        retryAt: r.retry_at ? iso(r.retry_at) : null,
      }));
    },
    async progress(r: TaskRun) {
      await preserveReferences(r.steps, () =>
        db.query(
          `UPDATE processing_runs SET status=$2,steps=$3::jsonb,error_code=$4,finished_at=$5,item_failures=$6,
          retry_at=CASE WHEN $2 IN ('failed','interrupted') AND $5::timestamptz IS NOT NULL
            AND retry_attempt<2 AND (trigger<>'manual' OR retry_of_run_id IS NOT NULL)
            AND NOT EXISTS(SELECT 1 FROM processing_runs child WHERE child.retry_of_run_id=processing_runs.id)
            THEN $5::timestamptz + ${retryDelay}
            ELSE NULL END WHERE id=$1`,
          [
            r.id,
            r.status,
            JSON.stringify(r.steps),
            r.errorCode,
            r.finishedAt,
            r.itemFailures ?? 0,
          ],
        ),
      );
    },
    async retryCollectionEvent(
      t: ProcessingTask,
      previous: TaskRun,
      since?: string,
    ): Promise<CollectionEvent | null> {
      const cfg = t.definition.onCollection,
        event = previous.collectionEvent;
      if (!cfg || !event) return null;
      const rows = (
        await db.query(
          `SELECT i.id,s.id AS source_id,COALESCE(i.content_kind,s.content_kind,'document') AS content_kind,i.first_seen_at,
        c.sequence,c.created_at FROM sources s
        LEFT JOIN collected_items i ON i.source_id=s.id AND i.id=ANY($1::uuid[])
        LEFT JOIN collection_changes c ON c.item_id=i.id AND c.sequence=ANY($2::bigint[])
        WHERE s.id=ANY($3::uuid[])`,
          [
            event.changes.map((c) => c.itemId),
            event.changes.map((c) => c.sequence),
            [...new Set(event.changes.map((c) => c.sourceId))],
          ],
        )
      ).rows;
      // A removed source no longer supplies inputs. Keep the other changes in
      // a mixed batch and preserve the original run as recorded.
      const sources = new Set(rows.map((r) => String(r.source_id)));
      const changes = event.changes.filter((change) =>
        sources.has(change.sourceId),
      );
      if (!changes.length) return null;
      const admittedSince = previous.definition.onCollection?.committedSince;
      for (const change of changes) {
        const item = rows.find((r) => String(r.id) === change.itemId);
        if (
          !item ||
          String(item.source_id) !== change.sourceId ||
          (cfg.sourceIds.length && !cfg.sourceIds.includes(change.sourceId)) ||
          !cfg.contentKinds.includes(
            change.contentKind as 'document' | 'message' | 'record',
          ) ||
          item.content_kind !== change.contentKind ||
          (cfg.onlyNew && !change.isNew) ||
          (since && Date.parse(iso(item.first_seen_at)) < Date.parse(since))
        )
          return null;
        if (cfg.committedSince) {
          const committed = rows.find(
            (r) => String(r.sequence) === change.sequence,
          )?.created_at;
          // An immutable, previously admitted snapshot proves the same or a weaker commit cutoff.
          // A stricter new cutoff still requires the original retained commit timestamp.
          if (
            committed
              ? Date.parse(iso(committed)) < Date.parse(cfg.committedSince)
              : !admittedSince ||
                Date.parse(admittedSince) < Date.parse(cfg.committedSince)
          )
            return null;
        }
      }
      return {
        ...event,
        changes,
        selection: [...new Set(changes.map((c) => c.itemId))].sort(),
        replayAcknowledged: true,
      };
    },
    async collectionEvent(
      t: ProcessingTask,
      since?: string,
      selection?: string[],
      replayAcknowledged = false,
    ): Promise<CollectionEvent | null> {
      if (!t.definition.onCollection) return null;
      return db.transaction(async (tx) => {
        const through = String(
          (
            await tx.query(
              'SELECT value FROM collection_change_clock WHERE id=1',
            )
          ).rows[0].value,
        );
        const cfg = t.definition.onCollection!;
        if (replayAcknowledged && !selection)
          throw new CollectionError('TASK_TRIGGER_INVALID');
        const parameters = [
          replayAcknowledged ? '0' : t.collectionCursor,
          through,
          cfg.sourceIds,
          cfg.contentKinds,
          cfg.onlyNew ?? false,
          since ?? null,
          selection?.length ?? cfg.batchSize,
          cfg.committedSince ?? null,
          t.id,
        ];
        const filter = replayAcknowledged
          ? collectionScopeFilter
          : collectionFilter;
        const selectionParameter = replayAcknowledged ? 9 : 10;
        const query = selection
          ? `SELECT * FROM (SELECT DISTINCT ON (c.item_id) c.* ${filter}
               AND c.item_id=ANY($${selectionParameter}::uuid[]) ORDER BY c.item_id,c.sequence DESC) latest
             ORDER BY sequence LIMIT $7`
          : `SELECT c.* ${collectionFilter} ORDER BY c.sequence LIMIT $7`;
        let priorityRows: Record<string, unknown>[] = [];
        if (!selection && cfg.recentWindowSeconds) {
          const recentRuns = (
            await tx.query(
              `SELECT collection_event->>'priority' AS priority FROM processing_runs
             WHERE task_id=$1 AND collection_event IS NOT NULL
               AND NOT (collection_event ? 'selection')
             ORDER BY started_at DESC,id DESC LIMIT 3`,
              [t.id],
            )
          ).rows;
          const serveOldest =
            recentRuns.length === 3 &&
            recentRuns.every((row) => row.priority === 'true');
          if (!serveOldest)
            priorityRows = (
              await tx.query(
                `SELECT c.* ${collectionFilter}
             AND c.created_at >= clock_timestamp()-$10*interval '1 second'
             ORDER BY c.is_new DESC,c.sequence DESC LIMIT $7`,
                [...parameters, cfg.recentWindowSeconds],
              )
            ).rows.sort(sequenceOrder);
        } else if (!selection && cfg.prioritySourceIds?.length) {
          priorityRows = (
            await tx.query(
              `SELECT c.* ${collectionFilter} AND c.source_id=ANY($10::uuid[]) ORDER BY c.sequence LIMIT $7`,
              [...parameters, cfg.prioritySourceIds],
            )
          ).rows;
        }
        let rows = priorityRows.length
          ? priorityRows
          : (
              await tx.query(
                query,
                selection
                  ? [
                      ...(replayAcknowledged
                        ? parameters.slice(0, 8)
                        : parameters),
                      selection,
                    ]
                  : parameters,
              )
            ).rows;
        if (
          replayAcknowledged &&
          selection &&
          rows.length !== selection.length
        ) {
          const found = new Set(rows.map((row) => String(row.item_id)));
          const missing = selection.filter((id) => !found.has(id));
          // Queue cleanup must not erase an owner's ability to retry evidence
          // retained by this same task. A snapshot lacks commit timestamps, so
          // it cannot establish a committedSince condition after queue pruning.
          const retained = await tx.query(
            `SELECT DISTINCT ON (i.id)
               change->>'sequence' AS sequence, i.id AS item_id, i.source_id,
               change->>'contentHash' AS content_hash,
               change->>'contentKind' AS content_kind,
               (change->>'isNew' = 'true') AS is_new
             FROM processing_runs r
             CROSS JOIN LATERAL jsonb_array_elements(
               COALESCE(r.collection_event->'changes', '[]'::jsonb)) AS snapshot(change)
             JOIN collected_items i ON i.id::text = change->>'itemId'
             JOIN sources s ON s.id = i.source_id
             WHERE r.task_id=$1 AND i.id=ANY($2::uuid[])
               AND change->>'sourceId'=i.source_id::text
               AND (cardinality($3::uuid[])=0 OR i.source_id=ANY($3::uuid[]))
               AND change->>'contentKind'=ANY($4::text[])
               AND COALESCE(i.content_kind,s.content_kind,'document')=change->>'contentKind'
               AND (NOT $5::boolean OR change->>'isNew'='true')
               AND ($6::timestamptz IS NULL OR i.first_seen_at >= $6)
               AND $7::timestamptz IS NULL
               AND (change->>'sequence')::bigint <= $8::bigint
             ORDER BY i.id,(change->>'sequence')::bigint DESC,r.started_at DESC`,
            [
              t.id,
              missing,
              cfg.sourceIds,
              cfg.contentKinds,
              cfg.onlyNew ?? false,
              since ?? null,
              cfg.committedSince ?? null,
              through,
            ],
          );
          rows = [...rows, ...retained.rows].sort(sequenceOrder);
        }
        if (selection && rows.length !== selection.length) return null;
        if (!rows.length) {
          await tx.query(
            'UPDATE processing_tasks SET collection_cursor=GREATEST(collection_cursor,$2::bigint) WHERE id=$1',
            [t.id, through],
          );
          return null;
        }
        return {
          after: replayAcknowledged ? '0' : t.collectionCursor,
          through: String(rows.at(-1)!.sequence),
          ...(priorityRows.length > 0 && { priority: true }),
          ...(selection && { selection }),
          ...(replayAcknowledged && { replayAcknowledged: true }),
          changes: rows.map((r) => ({
            sequence: String(r.sequence),
            itemId: String(r.item_id),
            sourceId: String(r.source_id),
            contentHash: String(r.content_hash),
            contentKind: String(r.content_kind),
            isNew: Boolean(r.is_new),
          })),
        };
      });
    },
    async collectionBacklog(t: ProcessingTask, since?: string) {
      const cfg = t.definition.onCollection!;
      const {
        rows: [row],
      } = await db.query(
        `SELECT count(*)::int AS count, min(created_at) AS oldest FROM (
           SELECT c.created_at ${collectionFilter} ORDER BY c.sequence LIMIT $7
         ) pending`,
        [
          t.collectionCursor,
          null,
          cfg.sourceIds,
          cfg.contentKinds,
          cfg.onlyNew ?? false,
          since ?? null,
          backlogLimit + 1,
          cfg.committedSince ?? null,
          t.id,
        ],
      );
      const count = Number(row.count);
      return {
        count: Math.min(count, backlogLimit),
        hasMore: count > backlogLimit,
        oldestAt: row.oldest ? iso(row.oldest) : null,
      };
    },
    async tableBacklog(t: ProcessingTask) {
      const cfg = t.definition.onTable;
      if (!cfg) return { count: 0, hasMore: false, oldestAt: null };
      const [result] = (
        await db.query(
          `SELECT count(*) AS count,min(created_at) AS oldest FROM (
        SELECT c.created_at FROM data_changes c WHERE c.sequence>$1::bigint AND c.table_id=$2
          AND ($6::jsonb IS NULL OR c.value @> $6::jsonb)
          AND c.operation=ANY($3::text[]) AND NOT EXISTS (
            SELECT 1 FROM table_priority_receipts p WHERE p.task_id=$4 AND p.sequence=c.sequence)
        ORDER BY c.sequence LIMIT $5
      ) pending`,
          [
            t.tableCursor,
            cfg.tableId,
            cfg.operations,
            t.id,
            backlogLimit + 1,
            cfg.where ? JSON.stringify(cfg.where) : null,
          ],
        )
      ).rows;
      const count = Number(result.count);
      return {
        count: Math.min(count, backlogLimit),
        hasMore: count > backlogLimit,
        oldestAt: result.oldest ? iso(result.oldest) : null,
      };
    },
    async tableEvent(t: ProcessingTask): Promise<TableEvent | null> {
      const cfg = t.definition.onTable;
      if (!cfg) return null;
      return db.transaction(async (tx) => {
        const through = String(
          (await tx.query('SELECT value FROM data_change_clock WHERE id=1'))
            .rows[0].value,
        );
        const parameters = [
          t.tableCursor,
          through,
          cfg.tableId,
          cfg.operations,
          cfg.batchSize,
          t.id,
          cfg.select ?? null,
          cfg.where ? JSON.stringify(cfg.where) : null,
        ];
        const filter = `FROM data_changes c WHERE c.sequence>$1::bigint AND c.sequence<=$2::bigint
          AND c.table_id=$3 AND c.operation=ANY($4::text[])
          AND ($8::jsonb IS NULL OR c.value @> $8::jsonb)
          AND NOT EXISTS (SELECT 1 FROM table_priority_receipts p WHERE p.task_id=$6 AND p.sequence=c.sequence)`;
        const projection = `c.sequence,c.key,c.operation,
          CASE WHEN $7::text[] IS NULL THEN c.value ELSE
            (SELECT coalesce(jsonb_object_agg(field,c.value->field),'{}'::jsonb)
             FROM unnest($7::text[]) field WHERE c.value ? field) END AS value`;
        let priority = false,
          rows: Record<string, unknown>[] = [];
        if (cfg.recentWindowSeconds) {
          const recentRuns = (
            await tx.query(
              `SELECT table_event->>'priority' AS priority FROM processing_runs
            WHERE task_id=$1 AND table_event IS NOT NULL ORDER BY started_at DESC,id DESC LIMIT 3`,
              [t.id],
            )
          ).rows;
          if (
            recentRuns.length < 3 ||
            !recentRuns.every((row) => row.priority === 'true')
          ) {
            rows = (
              await tx.query(
                `SELECT ${projection} ${filter}
              AND c.created_at>=clock_timestamp()-$9*interval '1 second' ORDER BY c.sequence DESC LIMIT $5`,
                [...parameters, cfg.recentWindowSeconds],
              )
            ).rows.sort(sequenceOrder);
            priority = rows.length > 0;
          }
        }
        if (!rows.length)
          rows = (
            await tx.query(
              `SELECT ${projection} ${filter} ORDER BY c.sequence LIMIT $5`,
              parameters,
            )
          ).rows;
        if (!rows.length) {
          await tx.query(
            'UPDATE processing_tasks SET table_cursor=GREATEST(table_cursor,$2::bigint) WHERE id=$1',
            [t.id, through],
          );
          await tx.query(
            'DELETE FROM table_priority_receipts WHERE task_id=$1 AND sequence<=$2::bigint',
            [t.id, through],
          );
          return null;
        }
        const changes: TableEvent['changes'] = [];
        let bytes = 0;
        for (const r of priority ? [...rows].reverse() : rows) {
          const change = {
            sequence: String(r.sequence),
            key: String(r.key),
            operation: r.operation as 'put' | 'delete',
            value: r.value as JsonValue,
          };
          const size = JSON.stringify(change).length;
          if (changes.length && bytes + size > 400 * 1024) break;
          changes.push(change);
          bytes += size;
        }
        if (priority) changes.reverse();
        return {
          kind: 'table',
          tableId: cfg.tableId,
          after: t.tableCursor,
          through: changes.at(-1)!.sequence,
          ...(priority && { priority: true }),
          changes,
        };
      });
    },
    async saveResult(
      r: TaskRun,
      nodeId: string,
      key: string,
      title: string,
      content: JsonValue,
    ) {
      return result(
        (
          await preserveReferences(content, () =>
            db.query(
              `INSERT INTO processing_results(id,task_id,run_id,node_id,key,title,content) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT(run_id,node_id,key) DO UPDATE SET title=EXCLUDED.title,content=EXCLUDED.content RETURNING *`,
              [
                randomUUID(),
                r.taskId,
                r.id,
                nodeId,
                key,
                title,
                JSON.stringify(content),
              ],
            ),
          )
        ).rows[0]!,
      );
    },
    async results(runId: string) {
      return (
        await db.query(
          'SELECT * FROM processing_results WHERE run_id=$1 ORDER BY created_at,id',
          [runId],
        )
      ).rows.map(result);
    },
    async recover() {
      await db.query(
        `UPDATE processing_runs SET status='interrupted',error_code='TASK_INTERRUPTED',finished_at=clock_timestamp(),retry_at=CASE WHEN retry_attempt<2 AND (trigger<>'manual' OR retry_of_run_id IS NOT NULL) THEN clock_timestamp()+${retryDelay} ELSE NULL END,steps=(SELECT jsonb_agg(CASE WHEN s->>'status'='running' THEN s || jsonb_build_object('status','interrupted','errorCode','TASK_INTERRUPTED','finishedAt',clock_timestamp()) WHEN s->>'status'='pending' THEN s || '{"status":"skipped"}'::jsonb ELSE s END) FROM jsonb_array_elements(steps) s) WHERE status='running'`,
      );
      // Former save/admission paths applied intervalSeconds to event tasks too.
      // Restart rechecks those subscriptions without moving input or retry state.
      await db.query(`UPDATE processing_tasks SET next_run_at=clock_timestamp()
        WHERE definition->>'enabled'='true' AND (definition ? 'onCollection' OR definition ? 'onTable')
          AND next_run_at>clock_timestamp()`);
    },
  };
}
export type TaskStore = ReturnType<typeof createTaskStore>;
