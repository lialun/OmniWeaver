import { CollectionError } from '@omniweaver/collector-engine';
import { load } from 'cheerio';
import { z } from 'zod';
import {
  resultField,
  resultOrder,
  tableId,
  tableQuery,
  type TableService,
} from '../tables/service.ts';
import type { TaskDefinition } from './contracts.ts';
import type { PublishedService } from './services.ts';

const viewId = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const field = resultField.refine(
  (key) =>
    !['constructor', '__proto__', 'prototype'].includes(key) &&
    !key.includes('\0'),
);
const pageView = z
  .strictObject({
    id: viewId,
    tableId,
    fields: z
      .array(field)
      .min(1)
      .max(40)
      .refine((keys) => new Set(keys).size === keys.length),
    where: tableQuery.shape.where,
    orderBy: resultOrder.optional(),
  })
  .refine(
    (view) => !view.orderBy || view.fields.includes(view.orderBy.field),
    'Order by a displayed field.',
  );

const actionName = z.string().regex(/^biz_[a-z][a-z0-9_]{0,58}$/);
export const servicePage = z.strictObject({
  actions: z
    .array(actionName)
    .max(15)
    .refine((names) => new Set(names).size === names.length)
    .optional()
    .describe(
      'Other service names in this bundle allowed as data-topic-service buttons. Omit the page owner. Source actions are not eligible.',
    ),
  html: z.string().trim().min(1).max(200000),
  css: z.string().max(100000).default(''),
  views: z
    .array(pageView)
    .max(12)
    .refine(
      (views) => new Set(views.map((view) => view.id)).size === views.length,
    ),
});

export const servicePageQuery = z.strictObject({
  name: actionName,
  release: z.string().min(1).max(80),
  viewId,
  offset: tableQuery.shape.offset,
  limit: tableQuery.shape.limit,
  query: tableQuery.shape.query,
  where: tableQuery.shape.where,
  orderBy: resultOrder.optional(),
});

function invalid(message: string): never {
  throw new CollectionError('TASK_SERVICE_INVALID', message);
}

// The host binds only these declared controls. Rendering still sanitizes
// markup and runs in an isolated document, independently of this validation.
export function validateServicePage(definition: TaskDefinition) {
  const service = definition.service;
  if (!service?.page) return;
  if (service.target !== 'workspace') invalid('独立页面仅可绑定工作台应用。');
  const { html, views, actions = [] } = service.page;
  if (actions.includes(service.name))
    invalid('当前服务已可直接使用，无需在页面操作中重复声明。');
  const allowed = new Set([service.name, ...actions]);
  const $ = load(html, {}, false);
  if (
    $('[data-workspace-open],[data-workspace-list],[data-workspace-item]')
      .length
  )
    invalid('独立页面不能访问工作区导航或目录。');
  $('[data-topic-service]').each((_, button) => {
    if (
      button.name !== 'button' ||
      !allowed.has($(button).attr('data-topic-service')!)
    )
      invalid('页面按钮只能打开当前服务或已声明的同包服务表单。');
  });
  const bindings = new Map(views.map((view) => [view.id, view]));
  $('[data-topic-view]').each((_, element) => {
    const section = $(element);
    const view = bindings.get(section.attr('data-topic-view')!);
    if (
      !view ||
      section.find('[data-topic-view]').length ||
      !section.find('template').length
    )
      invalid('页面区块必须引用已声明的视图，提供行模板且不能嵌套。');
    section.find('[data-field],[data-topic-filter]').each((_, entry) => {
      const key = $(entry).attr('data-field');
      const filter = $(entry).attr('data-topic-filter');
      if (
        (key !== undefined && !view.fields.includes(key)) ||
        (filter !== undefined &&
          (!view.fields.includes(filter) || Object.hasOwn(view.where, filter)))
      )
        invalid('请使用视图公开的字段，筛选项不可覆盖固定条件。');
    });
    section.find('[data-topic-sort] option').each((_, option) => {
      const value = $(option).attr('value') ?? $(option).text().trim();
      if (!value) return;
      const match = /^(.+):(asc|desc)$/.exec(value);
      if (!match || !view.fields.includes(match[1]))
        invalid('排序选项只能使用视图公开的字段。');
    });
  });
  for (const view of views) {
    if (
      !definition.nodes.some(
        (node) =>
          node.tools?.includes('table_rows_list') &&
          node.tables?.some(
            (grant) =>
              grant.id === view.tableId &&
              ['read', 'write', 'manage'].includes(grant.access),
          ),
      )
    )
      invalid(
        '页面读取的数据表与 table_rows_list 必须由同一个工作流节点明确授权。',
      );
  }
}

// Resolve only within the reviewed member set. A global name lookup could
// accidentally connect an unrelated instance service to an imported page.
export function validatePageActions(
  definitions: readonly Pick<TaskDefinition, 'service'>[],
) {
  const members = new Map(
    definitions.flatMap(({ service }) =>
      service ? [[service.name, service] as const] : [],
    ),
  );
  for (const owner of members.values()) {
    for (const name of owner.page?.actions ?? []) {
      const target = members.get(name);
      if (!target || name === owner.name || target.target === 'source')
        invalid(
          '页面引用的操作必须是同一应用包中的其他服务，且不能要求数据源上下文。',
        );
    }
  }
}

export async function readServicePage(
  tables: TableService,
  item: PublishedService,
  raw: unknown,
) {
  const q = servicePageQuery.parse(raw);
  if (
    item.name !== q.name ||
    item.paused ||
    !item.page ||
    item.target !== 'workspace'
  )
    throw new CollectionError('TASK_SERVICE_NOT_FOUND');
  if (item.release !== q.release)
    throw new CollectionError('TASK_REVISION_CONFLICT');
  const view = item.page.views.find((view) => view.id === q.viewId);
  if (
    !view ||
    Object.keys(q.where).some(
      (key) => !view.fields.includes(key) || Object.hasOwn(view.where, key),
    ) ||
    (q.orderBy && !view.fields.includes(q.orderBy.field))
  )
    throw new CollectionError('INVALID_ARGUMENT');
  // Search the projected fields inside PostgreSQL, before pagination. Searching
  // entire rows would expose hidden values through matches and page counts.
  const { items, nextOffset } = await tables.rows(
    {
      tableId: view.tableId,
      where: { ...view.where, ...q.where },
      query: q.query,
      orderBy: q.orderBy ?? view.orderBy,
      offset: q.offset,
      limit: q.limit,
      select: view.fields,
    },
    undefined,
    view.fields,
  );
  return { items: items.map(({ value }) => ({ value })), nextOffset };
}
