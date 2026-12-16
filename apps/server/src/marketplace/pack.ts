import type { AuthService } from '../auth/service.ts';
import { driverInputSchema } from '../auth/validation.ts';
import { z } from 'zod';
import { sourceInputSchema } from '@omniweaver/collector-engine';
import { adapterPackage, type AdapterService } from '../source/adapters.ts';
import type { SourceService } from '../source/service.ts';
import type { TopicService } from '../topics/service.ts';
import type { TaskService } from '../tasks/service.ts';
import type { TableService } from '../tables/service.ts';
import type { LlmSettings } from '../ai/llm/settings.ts';
import { modelAdapterDefinition } from '../ai/llm/adapters.ts';
import { createGuidanceService } from '../ai/guidance.ts';
import type { SettingsStore } from '../persistence/settings.ts';
import type { PolicyService } from '../policies/service.ts';
import { policyId } from '../policies/service.ts';
import type { Applications } from '../applications/catalog.ts';
import { computationOwner } from '../applications/operation-names.ts';
import { toolOwner } from '../applications/native.ts';
import { guidanceAvailable } from '../applications/catalog.ts';
import {
  directDependencies,
  checkPackage,
  checkPublic,
  summarize,
} from './library.ts';
import { metadata, portableKinds, error } from './contracts.ts';

export type Owners = {
  auth?: () => Pick<AuthService, 'driver' | 'saveDriver'>;
  tasks: TaskService;
  applications: Applications;
  adapters?: AdapterService;
  sources?: SourceService;
  topics?: TopicService;
  tables?: TableService;
  llmSettings?: LlmSettings;
  settingsStore?: SettingsStore;
  policies?: PolicyService;
};
export const buildRequest = z.strictObject({
  manifest: metadata,
  resources: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
        kind: portableKinds,
        from: z
          .string()
          .min(1)
          .max(160)
          .optional()
          .describe(
            'Local resource ID, service name or bundle key. Use revision for its exact revision, updatedAt or release.',
          ),
        revision: z.string().max(200).optional(),
        definition: z
          .record(z.string(), z.json())
          .optional()
          .describe(
            'Explicit portable definition instead of a local resource reference.',
          ),
      }),
    )
    .min(1)
    .max(32),
});
export async function buildPackage(owners: Owners, raw: unknown) {
  const { manifest, resources } = buildRequest.parse(raw);
  const revisionBefore = owners.applications.list().revision;
  const notices: string[] = [];
  const output = [];
  for (const { id, kind, from, revision, definition } of resources) {
    if (definition) {
      if (from || revision) error('定义与本机引用只能选一个。');
      output.push({ id, kind, definition });
      continue;
    }
    if (!from || !revision) error('读取本机资源需要指定来源和当前修订。');
    const verify = (value: unknown) => {
      if (String(value) !== revision)
        error('资源已更改，请重新读取。', 'APPLICATION_CONFLICT');
    };
    let body: unknown;
    if (kind === 'workflow' || kind === 'bundle') {
      body = await owners.tasks.exportPackage({
        kind,
        id: from,
        release: revision,
      });
    } else if (
      kind === 'adapter' &&
      owners.adapters &&
      owners.applications.enabled('collection')
    ) {
      const entry = await owners.adapters.get(from);
      verify(entry.updatedAt);
      body = adapterPackage(entry).definition;
    } else if (
      kind === 'source' &&
      owners.sources &&
      owners.applications.enabled('collection')
    ) {
      const source = await owners.sources.get(from, true);
      if (!source || source.auth || source.report)
        error('请先提供移除账号和上报绑定的采集源模板。');
      verify(source.updatedAt);
      body = sourceInputSchema.parse({
        ...Object.fromEntries(
          [
            'name',
            'description',
            'contentKind',
            'type',
            'url',
            'code',
            'dependencies',
            'config',
            'intervalSeconds',
            'browserProvider',
            'useProxy',
          ]
            .filter((k) => Object.hasOwn(source, k))
            .map((k) => [k, source[k as keyof typeof source]]),
        ),
        enabled: false,
      });
    } else if (
      kind === 'topic' &&
      owners.topics &&
      owners.applications.enabled('topics')
    ) {
      const topic = await owners.topics.get(from);
      verify(topic.revision);
      if (
        topic.taskIds.length ||
        topic.researchTaskIds.length ||
        topic.page?.actions?.length ||
        topic.page?.entry
      )
        notices.push(
          id + ' 已排除实例任务、导航和按钮绑定，请在目标实例重新绑定。',
        );
      body = {
        name: topic.name,
        objective: topic.objective,
        views: topic.views,
        page: topic.page
          ? { html: topic.page.html, css: topic.page.css }
          : null,
      };
    } else if (kind === 'table' && owners.tables) {
      const { revision, ...rest } = await owners.tables.get(from);
      verify(revision);
      body = rest;
    } else if (
      kind === 'login-driver' &&
      owners.auth &&
      owners.applications.enabled('accounts')
    ) {
      const driver = await owners.auth().driver(from);
      if (!driver) error('登录驱动不存在。');
      verify(driver.updatedAt);
      body = driverInputSchema.strip().parse(driver);
    } else if (kind === 'compute') {
      const owner = computationOwner(from) ?? toolOwner(from);
      if (!owner) error('请提供完整的计算工具名称。');
      const saved = owners.applications.readOperations({
        id: owner,
        name: from,
      });
      verify(saved.revision);
      if (
        !('current' in saved) ||
        !saved.current ||
        saved.current.handler.kind !== 'compute'
      )
        error('只有纯计算工具可以独立发布。');
      const { name: _, direct, handler, entry, ...base } = saved.current;
      if (direct || handler.workflow || entry?.target === 'source')
        notices.push('已去除首轮展示、工作流授权和来源上下文入口。');
      body = {
        ...base,
        ...(entry?.target === 'workspace' ? { entry } : {}),
        handler: {
          kind: 'compute',
          code: handler.code,
          input: handler.input,
          ...(handler.optional ? { optional: handler.optional } : {}),
        },
      };
    } else if (kind === 'operation') {
      const owner = toolOwner(from);
      if (!owner || !owners.applications.enabled(owner))
        error('请核对工具名称和所属应用。');
      const op = owners.applications.readOperations({ id: owner, name: from });
      verify(op.revision);
      if (
        !('current' in op) ||
        !op.current ||
        op.current.handler.kind === 'binding'
      )
        error('只能打包独立计算、授权查询投影或受控写入工具。');
      const { direct, ...operation } = op.current;
      if (operation.handler.kind === 'variant')
        notices.push(
          '写入工具将使用接收方的操作 ' +
            operation.handler.key +
            '，需单独确认激活。',
        );
      if (direct) notices.push('已取消首轮直接展示设置。');
      if (operation.handler.kind === 'compute' && operation.handler.workflow) {
        delete operation.handler.workflow;
        notices.push('工作流调用权限需要接收方重新开启。');
      }
      body = { id: owner, operation };
    } else if (
      kind === 'model-adapter' &&
      owners.llmSettings &&
      owners.applications.enabled('models')
    ) {
      const result = (await owners.llmSettings.adapters(from)) as {
        definition: { revision: string };
      };
      verify(result.definition.revision);
      body = modelAdapterDefinition.strip().parse(result.definition);
    } else if (
      (kind === 'prompt' || kind === 'skill') &&
      owners.settingsStore
    ) {
      const result = await createGuidanceService(owners.settingsStore, (key) =>
        guidanceAvailable(owners.applications, key),
      ).get(from);
      if (!result.entry) error('没有此项实例说明。');
      const { revision, previous, ...rest } = result.entry;
      verify(revision);
      body = rest;
    } else if (
      kind === 'policy' &&
      owners.policies &&
      owners.applications
        .list()
        .items.some((i) => i.policies.some((k) => k === from))
    ) {
      const rule = await owners.policies.get(policyId.parse(from));
      verify(rule.revision ?? rule.hash);
      body = { id: from, code: rule.code };
    } else error('请提供去除实例绑定后的可移植定义。');
    output.push({ id, kind, definition: body });
  }
  const requireOwner = (name: string) => {
    if (Object.hasOwn(manifest.requires, name)) return;
    const catalog = owners.applications.list();
    const item = catalog.items.find((app) => app.id === name);
    const version =
      item?.installedVersion ??
      item?.availableVersion ??
      catalog.computationPackages.find((app) => app.id === name)
        ?.installedVersion;
    if (!version) error('缺少依赖 ' + name);
    manifest.requires[name] = version;
    notices.push('已补充直接应用依赖 ' + name + ' ' + version);
  };
  for (const name of directDependencies(output)) requireOwner(name);
  if (owners.applications.list().revision !== revisionBefore)
    error('应用状态已更改。', 'APPLICATION_CONFLICT');
  const pack = checkPackage({ ...manifest, resources: output });
  checkPublic(pack);
  return {
    file: pack.name + '.json',
    package: pack,
    digest: summarize(pack).digest,
    notices,
    warning: '包含源代码、默认值和说明。公开前请逐项检查敏感信息、许可与权限。',
  };
}
