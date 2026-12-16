import {
  open,
  lstat,
  rename,
  writeFile,
  mkdir,
  unlink,
} from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  applicationId,
  readManifest,
  newer,
} from '../applications/packages.ts';
import { checkWorkflowTemplate } from '../applications/workflow.ts';
import { computationChanges, packageComputations } from './computations.ts';
import { checkOperations } from '../applications/operations.ts';
import {
  portableOperation,
  checkPackage,
  checkPublic,
  summarize,
  asWorkflow,
} from './library.ts';
import { resolvePlan, error, type Package, type Entry } from './contracts.ts';
import { policyContract, policyId } from '../policies/service.ts';
import {
  modelAdapterDefinition,
  prepareModelAdapter,
} from '../ai/llm/adapters.ts';
import {
  validateDriverInput,
  compileDriver,
  driverInputSchema,
} from '../auth/validation.ts';
import { compile } from '@omniweaver/runtime';
import {
  collectorDeclarations,
  collectorEntryCheck,
} from '@omniweaver/collector-sdk/host';
import { bundlePackage } from '../tasks/bundles.ts';
import { sourceInputSchema } from '@omniweaver/collector-engine';

export async function validateCode(pack: Package, signal?: AbortSignal) {
  await checkOperations(packageComputations(pack), signal);
  for (const resource of pack.resources) {
    const raw = resource.definition;
    if (resource.kind === 'workflow' || resource.kind === 'module')
      await checkWorkflowTemplate(asWorkflow(pack, resource), signal);
    if (resource.kind === 'bundle') {
      for (const definition of bundlePackage.parse(raw).workflows)
        await checkWorkflowTemplate(
          { format: 'omniweaver.workflow/1', definition },
          signal,
        );
    }
    if (resource.kind === 'policy') {
      const prepared = await compile(
        String(raw.code),
        await policyContract(policyId.parse(raw.id)),
        { signal },
      );
      if (Object.keys(prepared.dependencies ?? {}).length)
        error('规则不能引入额外依赖。');
    }
    if (resource.kind === 'adapter')
      await compile(
        String(raw.code),
        {
          moduleName: '@omniweaver/collector-sdk',
          declarations: collectorDeclarations,
          entryCheck: 'export {};',
        },
        { signal },
      );
    if (resource.kind === 'source') {
      const source = sourceInputSchema.parse(raw);
      if (source.code)
        await compile(
          source.code,
          {
            moduleName: '@omniweaver/collector-sdk',
            declarations: collectorDeclarations,
            entryCheck: collectorEntryCheck,
          },
          { signal },
        );
    }
    if (resource.kind === 'operation')
      await checkOperations([portableOperation.parse(raw).operation], signal);
    if (resource.kind === 'model-adapter')
      await prepareModelAdapter(modelAdapterDefinition.parse(raw), signal);
    if (resource.kind === 'login-driver') {
      const driver = driverInputSchema.parse(raw);
      validateDriverInput(driver);
      await compileDriver(driver);
    }
  }
}
export async function validateLibrary(packs: Map<string, Package>) {
  const entries = new Map<string, Entry>();
  for (const id of applicationId.options) {
    const m = await readManifest(id);
    entries.set(id, {
      name: id,
      version: m.version,
      requires: Object.fromEntries(m.requires.map((d) => [d, '*'])),
    });
  }
  for (const pack of packs.values()) entries.set(pack.name, pack);
  for (const p of packs.values()) {
    checkPublic(p);
    resolvePlan(p.name, entries, new Map());
    await validateCode(p);
  }
}
export function compare(base: Package, next: Package) {
  if (
    next.name !== base.name ||
    (!newer(next.version, base.version) &&
      summarize(next).digest !== summarize(base).digest)
  )
    error('更改应用必须提升版本 ' + base.name, 'APPLICATION_VERSION_REUSED');
  const changes = computationChanges(
    packageComputations(base),
    packageComputations(next),
  );
  const affected = [...changes.removedTools, ...changes.changedInputs];
  if (
    affected.length &&
    base.version.split('.')[0] === next.version.split('.')[0]
  )
    error(
      '同一主版本需保留现有调用方式。新增参数请声明为可选，撤下工具或收紧输入请提升主版本。' +
        affected.join(', '),
    );
  return changes;
}

// The directory is administrator-controlled. Swap one bounded JSON snapshot,
// so a failed sync leaves the previous one in service.
export async function publishSnapshot(
  directory: string,
  packs: Map<string, Package>,
) {
  await validateLibrary(packs);
  const data = JSON.stringify([...packs.values()]);
  if (Buffer.byteLength(data) > 16 * 1024 * 1024) error('商店快照超出限制。');
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'marketplace.snapshot');
  if (!(await lstat(directory)).isDirectory()) error('商店快照目录无效。');
  const previous = await readSnapshot(directory);
  for (const p of previous.values()) {
    const next = packs.get(p.name);
    if (next) compare(p, next);
  }
  const tmp = path + '.' + randomUUID();
  await writeFile(tmp, data, { flag: 'wx', mode: 0o644 });
  try {
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
export async function readSnapshot(directory: string) {
  const result = new Map<string, Package>();
  const fd = await open(
    join(directory, 'marketplace.snapshot'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  });
  if (!fd) return result;
  let bytes: Buffer;
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024)
      error('商店快照超出限制。');
    bytes = Buffer.alloc(stat.size);
    if ((await fd.read(bytes)).bytesRead !== stat.size)
      error('快照读取不完整。');
  } finally {
    await fd.close();
  }
  const raw: unknown = JSON.parse(bytes.toString('utf8'));
  if (!Array.isArray(raw)) error('商店快照格式错误。');
  for (const item of raw) {
    const p = checkPackage(item);
    checkPublic(p);
    if (result.has(p.name)) error('重复应用名 ' + p.name);
    result.set(p.name, p);
  }
  return result;
}
