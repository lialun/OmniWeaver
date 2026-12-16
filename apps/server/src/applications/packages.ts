import {repairAction} from '../../applications/repair/host/permissions.ts';
import { operationSchema, validOperations } from './operations.ts';
import { policyId } from '../policies/service.ts';
import { validWorkflowTools } from './workflow-tools.ts';
import { automation, declaredAutomation } from './automation.ts';
import { fileURLToPath } from 'node:url';
import { readSkillFile } from '../ai/skills.mjs';
import { methodId, methodFiles, scene, type Scene } from '../ai/guidance.ts';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { SqlSession } from '../persistence/database.ts';

import {applicationId,type ApplicationId,methodOwners,viewOwners,promptOwner} from './native.ts';
export {applicationId,type ApplicationId,methodOwners,viewOwners,promptOwner} from './native.ts';

export const applicationContract = 'omniweaver.application/1';
export const sourceAction = z.strictObject({
  title: z.string().trim().min(1).max(80),
  englishTitle: z.string().trim().min(1).max(80).optional(),
  when: z.enum(['always', 'failed', 'succeeded', 'neverRun']).default('always'),
});
// The renderer owns these safe fragments. Releases select and order them.
// Status, newer failures and scheduling warnings always remain outside the layout.
const repairSections = ['summary', 'nextStep', 'diagnosis', 'actions'];
export const viewSections: Record<string, string[]> = {
  'source.list': ['sourceType', 'origin', 'interval', 'itemCount'],
  'source.repair-history': repairSections,
  'chat.repairs': repairSections,
  'research.list': [
    'reason',
    'quality',
    'codeReview',
    'evidence',
    'links',
    'samples',
    'coverage',
    'contentReview',
    'feedback',
  ],
};
export const sectionList = z.array(z.string().min(1).max(40)).min(1).max(16);
export function validSections(view: string, sections: string[]) {
  return (
    Object.hasOwn(viewSections, view) &&
    sections.length === new Set(sections).size &&
    sections.every((name) => viewSections[view].includes(name))
  );
}
export const viewTitle = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const releaseVersion = z
  .string()
  .regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/);
export const packageManifest = z.strictObject({
  sourceAction: sourceAction
    .extend({
      operation: z.literal(repairAction.operation),
      view: z.literal(repairAction.view),
      when: z.literal(repairAction.when),
    })
    .nullable()
    .optional(),
  contract: z.literal(applicationContract).default(applicationContract),
  id: applicationId,
  operations: z.array(operationSchema).max(128).optional(),
  modelDefaults: z.strictObject({
    chat: z.enum(['general','advanced']).optional(),
    task: z.enum(['general','advanced']).optional(),
    research: z.enum(['general','advanced']).optional(),
    repair: z.enum(['general','advanced']).optional(),
  }).optional(),
  starters: z.array(z.strictObject({
    title: viewTitle, englishTitle: viewTitle,
    code: z.string().trim().min(1).max(4096),
  })).min(1).max(8).optional(),
  automation: automation.nullable().optional(),
  workflowTools: z.array(z.string()).optional(),
  version: releaseVersion,
  workflow: z
    .strictObject({
      name: z.string().regex(/^biz_[a-z][a-z0-9_]{0,58}$/),
      version: releaseVersion,
      afterInstall: z
        .strictObject({
          zh: z.string().trim().min(1).max(320),
          en: z.string().trim().min(1).max(640),
        })
        .optional(),
    })
    .optional(),
  title: z.string().min(1).max(80),
  englishTitle: z.string().min(1).max(80),
  description: z.string().trim().min(1).max(1500).optional(),
  keywords: z.array(z.string().trim().min(1).max(60)).max(15).optional(),
  requires: z.array(applicationId),
  layouts: z.record(z.string(), sectionList).optional(),
  viewTitles: z
    .record(
      z.string(),
      z.strictObject({ title: viewTitle, englishTitle: viewTitle }),
    )
    .optional(),
  views: z.array(z.string().regex(/^[a-z]+\.[a-z-]+$/)),
  prompts: z.array(scene),
  methods: z.array(methodId).default([]),
  policies: z.array(policyId),
});
export type Manifest = z.infer<typeof packageManifest>;
export function parseManifest(id: ApplicationId, raw: unknown) {
  if (
    raw &&
    typeof raw === 'object' &&
    'contract' in raw &&
    raw.contract !== applicationContract
  )
    throw new CollectionError('APPLICATION_INCOMPATIBLE');
  const value = packageManifest.parse(raw);
  if (
    value.id !== id ||
    !validOperations(id,value.operations) ||
    (value.modelDefaults && id !== 'models') ||
    (value.starters && id !== 'workflows') ||
    (value.workflowTools !== undefined &&
      !validWorkflowTools(id, value.workflowTools)) ||
    value.views.some((view) => viewOwners[view] !== id) ||
    Object.entries(value.layouts ?? {}).some(
      ([view, sections]) =>
        !value.views.includes(view) || !validSections(view, sections),
    ) ||
    Object.keys(value.viewTitles ?? {}).some(
      (view) => !value.views.includes(view) || view === 'source.repair',
    ) ||
    (value.sourceAction !== undefined && id !== 'repair') ||
    (value.sourceAction && (!value.views.includes(value.sourceAction.view) ||
      (value.operations && !value.operations.some(op=>op.name===value.sourceAction?.operation && op.handler.kind==='binding')))) ||
    value.requires.includes(id) ||
    value.prompts.some((name) => promptOwner(name) !== id) ||
    value.methods.some((name) => methodOwners[name] !== id) ||
    value.policies.some((key) => key.split('-')[0] !== id) ||
    [
      value.requires,
      value.views,
      value.policies,
      value.prompts,
      value.methods,
    ].some((keys) => keys.length !== new Set(keys).size)
  )
    throw new CollectionError('APPLICATION_MANIFEST_INVALID');
  return { ...value, automation: declaredAutomation(id, value.automation) };
}

export function newer(available: string, installed: string) {
  const next = available.split('.').map(Number);
  const current = installed.split('.').map(Number);
  const first = next.findIndex((n, i) => n !== current[i]);
  return first !== -1 && next[first] > current[first];
}

// Only bundled IDs and declared policy names reach the filesystem.
function packageRoot(id:ApplicationId) {
  return new URL('../../applications/' + applicationId.parse(id) + '/',import.meta.url);
}
export async function readManifest(id:ApplicationId) {
  const file = new URL('manifest.json',packageRoot(id));
  return parseManifest(id,JSON.parse(await readFile(file,'utf8')));
}
export async function readBundled(id: ApplicationId) {
  const base = packageRoot(id);
  const manifest = await readManifest(id);
  const modules: Record<string, string> = {};
  if (manifest.workflow) {
    const content = await readFile(new URL('workflow.json', base), 'utf8');
    workflowFile(manifest, content);
    modules['workflow.json'] = content;
  }
  for (const name of manifest.policies) {
    const code = await readFile(new URL(name + '.ts', base), 'utf8');
    if (!code.trim()) throw new CollectionError('APPLICATION_MODULE_MISSING');
    modules[name] = code;
  }
  for (const name of manifest.prompts) {
    const text = await readFile(new URL(name + '.md', base), 'utf8');
    if (!text.trim()) throw new CollectionError('APPLICATION_MODULE_MISSING');
    modules[name + '.md'] = text;
  }
  const root = fileURLToPath(
    new URL('../../../../skills/operator/', import.meta.url),
  );
  for (const id of manifest.methods) {
    const [owner, path] = methodFiles[id];
    const text = methodBody(path, readSkillFile(root, owner, path).content);
    if (!text.trim()) throw new CollectionError('APPLICATION_MODULE_MISSING');
    modules[id + '.md'] = text;
  }
  return { manifest, modules };
}
export function methodBody(path: string, content: string) {
  return path === 'SKILL.md'
    ? content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
    : content;
}
export async function installBundled(
  tx: SqlSession,
  bundle: Awaited<ReturnType<typeof readBundled>> & { published?: boolean },
) {
  // A separately published candidate does not inherit the framework image's commit.
  const commit = bundle.published
    ? null
    : process.env.OMNI_APPLICATION_COMMIT || null;
  if (commit && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
    throw new Error('INVALID_APPLICATION_COMMIT');
  await tx.query(
    'INSERT INTO application_packages(id,manifest,modules,installed_commit) VALUES ($1,$2::jsonb,$3::jsonb,$4)',
    [
      bundle.manifest.id,
      JSON.stringify(bundle.manifest),
      JSON.stringify(bundle.modules),
      commit,
    ],
  );
}

// Keep comparison data after removal without exposing it as an active module.
const installedFrom = `FROM application_packages p JOIN application_installation i
  ON i.id=1 WHERE p.id=$1 AND i.applications->>p.id IN ('enabled','disabled')`;

export async function installedPolicy(db: SqlSession, name: string) {
  const id = name.split('-')[0];
  const [row] = (
    await db.query(`SELECT modules->>$2 AS code ${installedFrom}`, [id, name])
  ).rows;
  if (typeof row?.code !== 'string' || !row.code.trim())
    throw new CollectionError('APPLICATION_MODULE_MISSING');
  return row.code;
}

export async function installedPrompt(db: SqlSession, name: Scene) {
  const id = promptOwner(name);
  if (!id) throw new CollectionError('INVALID_ARGUMENT');
  const [row] = (
    await db.query(`SELECT modules->>$2 AS content ${installedFrom}`, [
      id,
      name + '.md',
    ])
  ).rows;
  if (typeof row?.content !== 'string' || !row.content.trim())
    throw new CollectionError('AGENT_PROMPT_MISSING');
  return row.content;
}

// Template code remains inert until the owner previews the portable package.
// Only its metadata is kept in the running application directory.
export function workflowFile(manifest: Manifest, content: unknown) {
  try {
    if (
      !manifest.workflow ||
      typeof content !== 'string' ||
      content.length > 65536
    )
      throw Error();
    const value = JSON.parse(content);
    if (
      value?.format !== 'omniweaver.workflow/1' ||
      value.definition?.service?.name !== manifest.workflow.name ||
      value.definition.service.version !== manifest.workflow.version
    )
      throw Error();
    return value as {
      format: 'omniweaver.workflow/1';
      definition: Record<string, unknown>;
    };
  } catch {
    throw new CollectionError('APPLICATION_INCOMPATIBLE');
  }
}
