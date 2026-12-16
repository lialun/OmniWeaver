import {packageComputations} from './computations.ts';
import {computationOwner} from '../applications/operation-names.ts';
import { constants } from 'node:fs';
import { open, readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {applicationId,toolOwner} from '../applications/native.ts';
import {operationSchema,validOperationEntry} from '../applications/operations.ts';
import {preparationRule} from '../applications/bindings/grants.ts';
import {binding,projectable} from '../applications/bindings/grants.ts';
import { workflowTools } from '../applications/workflow-tools.ts';
import { sourceInputSchema } from '@omniweaver/collector-engine';
import { topicDefinition } from '../topics/service.ts';
import { prepareTable } from '../tables/service.ts';
import { driverInputSchema } from '../auth/validation.ts';
import { modelAdapterDefinition } from '../ai/llm/adapters.ts';
import { adapterDefinition } from '../source/adapters.ts';
import { policyId } from '../policies/service.ts';
import { guidanceChange } from '../ai/guidance.ts';
import { taskDefinitionSchema } from '../tasks/contracts.ts';
import { bundlePackage, packageDigest } from '../tasks/bundles.ts';
import { servicePackage, validateService } from '../tasks/services.ts';
import { error, parsePackage, type Package } from './contracts.ts';

// An imported template can only create a fresh, namespaced tool. A host
// binding belongs to the receiving installation and is never transferred.
export const portableOperation=z.strictObject({id:applicationId,operation:operationSchema})
  .refine(({id,operation:op})=>{
    const h=op.handler;
    return validOperationEntry(op)&&!op.direct && op.name.startsWith(id+'__') && op.name.length>id.length+2 &&
      ((h.kind==='compute'&&!h.workflow)||
        (h.kind==='project'&&binding(h.key)?.id===id&&projectable.has(h.key))||
        (h.kind==='variant'&&binding(h.key)?.id===id&&!!preparationRule(h.key)));
  });
export const shipped = fileURLToPath(
  new URL('../../../../marketplace/', import.meta.url),
);
const moduleDefinition = z.strictObject({
  code: z.string().min(1).max(65536),
  inputSchema: z.record(z.string(), z.json()),
  outputSchema: z.record(z.string(), z.json()),
});
export const sharedAdapter = adapterDefinition
  .omit({ expectedReview: true, expectedUpdatedAt: true })
  .strict();
export function asWorkflow(p: Package, r: Package['resources'][number]) {
  if (r.kind === 'workflow') return servicePackage.parse(r.definition);
  const module = moduleDefinition.parse(r.definition);
  return {
    format: 'omniweaver.workflow/1',
    definition: {
      name: p.title,
      enabled: false,
      inputSchema: module.inputSchema,
      service: {
        name:
          'biz_' +
          p.name.replaceAll('-', '_') +
          (p.resources.filter((x) => x.kind === 'module').length > 1
            ? '_' + r.id
            : ''),
        description: p.description,
        version: p.version,
        outputNode: 'run',
        keywords: p.keywords,
      },
      nodes: [
        {
          id: 'run',
          name: p.title,
          code: module.code,
          outputSchema: module.outputSchema,
        },
      ],
    },
  };
}

// Only derive dependencies with a known owner. Generic data and service
// contracts cannot identify a provider by themselves.
export function directDependencies(
  resources: Array<{ kind: string; definition: unknown }>,
) {
  const names = new Set<string>();
  for (const r of resources) {
    const owner = (
      {
        page: 'topics',
        topic: 'topics',
        source: 'collection',
        adapter: 'collection',
        'login-driver': 'accounts',
        'model-adapter': 'models',
      } as Record<string, string>
    )[r.kind];
    if (owner) names.add(owner);
    if (r.kind==='operation') names.add(portableOperation.parse(r.definition).id);
    if (r.kind === 'policy')
      names.add(
        policyId.parse((r.definition as { id?: unknown })?.id).split('-')[0],
      );
    const definitions =
      r.kind === 'bundle'
        ? bundlePackage.parse(r.definition).workflows
        : r.kind === 'workflow'
          ? [servicePackage.parse(r.definition).definition]
          : [];
    for (const raw of definitions) {
      const d = taskDefinitionSchema.parse(raw);
      if (d.nodes.some(node=>node.modelCall)) names.add('models');
      if (d.onCollection || d.onSourceFailure || d.service?.target === 'source')
        names.add('collection');
      for (const node of d.nodes)
        for (const name of node.tools) {
          const owner = workflowTools[name]?.owner??computationOwner(name)??(name.includes('__')?toolOwner(name):undefined);
          if (owner) names.add(owner);
        }
    }
  }
  return names;
}

export function checkPackage(value: unknown) {
  const p = parsePackage(value);
  for (const name of directDependencies(p.resources))
    if (!Object.hasOwn(p.requires, name)) error('缺少应用依赖 ' + name);
  const operationNames = new Set(packageComputations(p).map(op=>op.name));
  function workflow(raw: unknown) {
    const d = taskDefinitionSchema.parse(raw);
    validateService(d);
    if (
      !d.service ||
      d.service.version !== p.version ||
      operationNames.has(d.service.name)
    )
      error('工作流版本必须与应用一致，操作名不能重复。');
    operationNames.add(d.service.name);
    if (
      d.dataFlow?.datasetInputs?.length ||
      d.enabled ||
      d.appSettings?.some((f) => f.value !== undefined) ||
      d.resourceBindings ||
      d.onCollection?.sourceIds.length ||
      d.onSourceFailure?.sourceIds.length ||
      d.onCollection?.prioritySourceIds?.length ||
      d.nodes.some(
        (n) =>
          n.httpAuthConnectionIds?.length ||
          n.browserSourceIds?.length ||
          n.mcp.length ||
          n.modelCall?.modelProfileId ||
          n.modelCall?.imageAssetIds?.length ||
          n.modelCall?.skills?.length,
      )
    )
      error('发布前请移除实例绑定、设置值和自动运行开关。');
  }
  for (const r of p.resources) {
    const d = r.definition;
    switch (r.kind) {
      case 'compute':break; // Already checked against the owning package name.
      case 'module':
      case 'workflow':
        workflow(asWorkflow(p, r).definition);
        break;
      case 'bundle': {
        const b = bundlePackage.parse(d);
        if (b.version !== p.version) error('组合包版本与应用不一致。');
        b.workflows.forEach(workflow);
        break;
      }
      case 'table':
        if (prepareTable(d).definition.publisherTaskId)
          error('独立表不能引用本机发布任务。');
        break;
      case 'page':
      case 'topic': {
        const topic = topicDefinition.parse(
          r.kind === 'page' ? { name: p.title, page: d } : d,
        );
        if (
          topic.page?.entry ||
          topic.page?.actions?.length ||
          topic.taskIds.length ||
          topic.researchTaskId ||
          topic.researchTaskIds?.length
        )
          error('专题请先去除实例任务、操作和导航绑定。');
        break;
      }
      case 'adapter':
        sharedAdapter.parse(d);
        break;
      case 'operation': {
        const {operation}=portableOperation.parse(d);
        if(operationNames.has(operation.name))error('工具名称重复。');
        operationNames.add(operation.name);
        break;
      }
      case 'model-adapter':
        modelAdapterDefinition.parse(d);
        break;
      case 'source': {
        const s = sourceInputSchema.parse(d);
        if (s.auth || s.report || s.enabled)
          error('采集源只允许无连接且暂停的定义。');
        break;
      }
      case 'login-driver':
        driverInputSchema.parse(d);
        break;
      case 'skill':
      case 'prompt': {
        const parsed = guidanceChange.parse({
          action: 'save',
          definition: d,
          expectedRevision: null,
        });
        if (
          parsed.action !== 'save' ||
          (r.kind === 'skill') !== parsed.definition.id.startsWith('instance-')
        )
          error('检查说明的类型和名称。');
        break;
      }
      case 'policy':
        z.strictObject({
          id: policyId,
          code: z.string().min(1).max(65536),
        }).parse(d);
        break;
    }
  }
  return p;
}

export function checkPublic(p: Package) {
  // Reject obvious secrets even in a nested example. Human review is still required.
  const content = JSON.stringify(p);
  if (
    /-----BEGIN (?:\w+ )?PRIVATE KEY-----|\b(?:gh[pousr]_[a-zA-Z0-9]{24,}|github_pat_[a-zA-Z0-9_]{22,}|sk-[A-Za-z0-9_-]{20,})|(?:https?|postgres(?:ql)?):\/\/[^/\s"@]+:[^/\s"@]+@|\/(?:Users|home)\/[^/]+\//i.test(
      content,
    ) ||
    /"(?:api[_-]?key|secret|access[_-]?token|refresh[_-]?token|cookie|password|authorization|private[_-]?key)"\s*:\s*"[^"]+"/i.test(
      content,
    )
  )
    error('疑似包含凭据或本地路径，不能发布。', 'INVALID_ARGUMENT');
}

export async function loadShelf(directory = shipped) {
  const packages = new Map<string, Package>();
  const root = await lstat(directory).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (!root) return packages;
  if (!root.isDirectory()) error('商店目录无效。');
  let total = 0;
  for (const file of (await readdir(directory)).sort()) {
    if (!file.endsWith('.json')) error('商店只允许同名 JSON 应用包。');
    const fd = await open(
      join(directory, file),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await fd.stat();
      total += info.size;
      if (!info.isFile() || info.size > 512 * 1024 || total > 16 * 1024 * 1024)
        error('应用商店文件无效或超出限制。');
      const buffer = Buffer.alloc(info.size);
      if (
        (await fd.read(buffer)).bytesRead !== info.size ||
        (await fd.stat()).size !== info.size
      )
        error('应用包读取期间已变化。');
      const p = checkPackage(
        JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(buffer)),
      );
      if (file !== p.name + '.json' || packages.has(p.name))
        error('文件名必须与唯一应用名一致。');
      checkPublic(p);
      packages.set(p.name, p);
    } finally {
      await fd.close();
    }
  }
  return packages;
}
export const summarize = (p: Package) => {
  const { resources, ...header } = p;
  return {
    ...header,
    digest: packageDigest(p),
    kinds: [...new Set(resources.map((r) => r.kind))],
  };
};
