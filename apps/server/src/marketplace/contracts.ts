import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import { applicationId, newer } from '../applications/packages.ts';

import { marketName } from '../applications/operation-names.ts';
export { marketName } from '../applications/operation-names.ts';
const version = z
  .string()
  .regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/);
const requires = z
  .record(marketName, version)
  .refine((r) => Object.keys(r).length <= 32);
export const metadata = z.strictObject({
  name: marketName,
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(1500),
  keywords: z.array(z.string().trim().min(1).max(60)).max(16).default([]),
  version,
  license: z.string().trim().min(1).max(90),
  requires: requires.default({}),
});
export const portableKinds = z.enum([
  'module',
  'compute',
  'workflow',
  'bundle',
  'topic',
  'table',
  'adapter',
  'model-adapter',
  'operation',
  'source',
  'login-driver',
  'skill',
  'prompt',
  'policy',
  'page',
]);
const resource = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  kind: portableKinds,
  definition: z.record(z.string(), z.json()),
});
export const marketPackage = metadata
  .extend({ resources: z.array(resource).min(1).max(32) })
  .superRefine((p, ctx) => {
    if (
      applicationId.safeParse(p.name).success ||
      new Set(p.resources.map((r) => r.id)).size !== p.resources.length ||
      Object.hasOwn(p.requires, p.name)
    )
      ctx.addIssue({
        code: 'custom',
        message: '名称与原生应用冲突、资源重名或依赖自身。',
      });
  });
export type Package = z.output<typeof marketPackage>;
export type Entry = {
  name: string;
  version: string;
  requires: Record<string, string>;
};
export function error(
  message: string,
  code = 'APPLICATION_INCOMPATIBLE',
): never {
  throw new CollectionError(code, message);
}
export function parsePackage(value: unknown) {
  if (Buffer.byteLength(JSON.stringify(value) ?? '') > 512 * 1024)
    error('应用包超过 512 KiB。');
  const parsed = marketPackage.safeParse(value);
  if (!parsed.success)
    error('应用清单无效，请核对名称、版本、许可、依赖和资源。');
  return parsed.data;
}
export function compatible(actual: string, min: string) {
  return actual.split('.')[0] === min.split('.')[0] && !newer(min, actual);
}

// One installed and one published candidate per name. Traverse only the version
// actually selected. Recompute the reachable set if a later branch raises a floor.
export function resolvePlan<T extends Entry>(
  root: string,
  available: Map<string, T>,
  installed: Map<string, T>,
) {
  const upgraded = new Set([root]);
  for (let pass = 0; pass <= available.size; pass++) {
    const visiting = new Set<string>(),
      done = new Set<string>(),
      ordered: T[] = [];
    const issues: string[] = [];
    let retry = false;
    function visit(name: string, minimum?: string) {
      const local = installed.get(name),
        candidate = available.get(name);
      if (
        local &&
        minimum &&
        minimum !== '*' &&
        !compatible(local.version, minimum) &&
        candidate &&
        compatible(candidate.version, minimum) &&
        newer(candidate.version, local.version) &&
        !upgraded.has(name)
      ) {
        upgraded.add(name);
        retry = true;
        return;
      }
      const selected = upgraded.has(name) ? candidate : (local ?? candidate);
      if (!selected) {
        issues.push('缺少依赖 ' + name);
        return;
      }
      if (
        minimum &&
        minimum !== '*' &&
        !compatible(selected.version, minimum)
      ) {
        issues.push(
          name +
            ' 需要同主版本且至少为 ' +
            minimum +
            '，当前为 ' +
            selected.version,
        );
        return;
      }
      if (visiting.has(name)) {
        issues.push('循环依赖 ' + [...visiting, name].join(' → '));
        return;
      }
      if (done.has(name)) return;
      if (visiting.size + done.size >= 64)
        error('一次安装最多处理 64 个应用。');
      visiting.add(name);
      for (const [dep, min] of Object.entries(selected.requires))
        visit(dep, min);
      visiting.delete(name);
      done.add(name);
      ordered.push(selected);
    }
    visit(root);
    if (retry) continue;
    if (issues.length) error(issues.join('；'), 'APPLICATION_DEPENDENCY');
    for (const item of ordered) {
      const prior = installed.get(item.name);
      if (prior && newer(prior.version, item.version))
        error('不能降级 ' + item.name);
    }
    for (const owner of installed.values()) {
      if (done.has(owner.name)) continue;
      for (const item of ordered) {
        const min = owner.requires[item.name];
        if (
          Object.hasOwn(owner.requires, item.name) &&
          min &&
          min !== '*' &&
          !compatible(item.version, min)
        )
          error(
            owner.name + ' 依赖 ' + item.name + ' ' + min,
            'APPLICATION_DEPENDENCY',
          );
      }
    }
    return ordered;
  }
  return error('无法解析依赖。');
}
