import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppManifest, AppRecordType } from '../apps/server/src/apps/contracts.ts';
import { scanHtmlDependencies, scanTypeScriptSource } from '../apps/server/src/apps/compiler.ts';
import {
  buildRegistryIndexFromDir,
  readBundleFromDir,
  type AppPackageBundle,
} from '../apps/server/src/apps/package.ts';
import { parseManifest } from '../apps/server/src/apps/service.ts';
import { extractSubscriptionDependencies } from '../apps/server/src/events/bus.ts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REGISTRY_DIR = resolve(process.argv[2] ? resolve(process.cwd(), process.argv[2]) : join(REPO_ROOT, 'registry'));

async function collectRecordSpecs(root: string): Promise<Map<string, AppRecordType>> {
  const specs = new Map<string, AppRecordType>();
  for (const sub of ['system', 'apps']) {
    const dir = join(root, sub);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const appDir = join(dir, entry.name);
      const mst = await stat(join(appDir, 'manifest.json')).catch(() => undefined);
      if (!mst?.isFile()) continue;
      const bundle = await readBundleFromDir(appDir);
      const manifest = parseManifest(bundle.files);
      for (const rt of manifest.recordTypes ?? []) {
        specs.set(`${manifest.id}:${rt.type}`, rt);
      }
    }
  }
  return specs;
}

function extractBundleDependencies(
  bundle: AppPackageBundle,
  manifest: AppManifest,
  specMap: Map<string, AppRecordType>,
): string[] {
  const deps = new Set<string>();
  const allowSystemDriver = Boolean(manifest.systemDriver);

  for (const [relPath, src] of Object.entries(bundle.files)) {
    if (relPath.endsWith('.ts')) {
      const s = scanTypeScriptSource(src, relPath, { allowSystemDriver });
      for (const a of s.appDeps) if (a !== manifest.id) deps.add(a);
    } else if (relPath.endsWith('.html')) {
      const s = scanHtmlDependencies(src, { ownerAppId: manifest.id });
      for (const a of s.appDeps) if (a !== manifest.id) deps.add(a);
    }
  }

  for (const ev of manifest.triggers?.events ?? []) {
    for (const d of extractSubscriptionDependencies(ev.filter as Parameters<typeof extractSubscriptionDependencies>[0])) {
      if (d.toKind === 'app' && d.toId !== manifest.id) deps.add(d.toId);
    }
  }

  for (const rec of bundle.records) {
    if (rec.hostApp !== manifest.id) deps.add(rec.hostApp);
    const spec = specMap.get(`${rec.hostApp}:${rec.recordType}`);
    for (const rf of spec?.refFields ?? []) {
      const [tApp] = rf.target.split(':');
      if (tApp && tApp !== manifest.id && rec.row[rf.field]) deps.add(tApp);
    }
    for (const cc of spec?.codeColumns ?? ['code', 'driver_code', 'html']) {
      const raw = rec.row[cc];
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const isHtml = /^\s*</.test(raw) && /<script\b/i.test(raw);
      const s = isHtml ? scanHtmlDependencies(raw) : scanTypeScriptSource(raw, `${cc}.ts`);
      for (const a of s.appDeps) if (a !== manifest.id) deps.add(a);
    }
    if (spec?.subscriptionColumn && rec.row[spec.subscriptionColumn]) {
      const rawSub = rec.row[spec.subscriptionColumn];
      const filterObj =
        typeof rawSub === 'string' && rawSub.trim()
          ? (JSON.parse(rawSub) as Record<string, unknown>)
          : rawSub && typeof rawSub === 'object' && !Array.isArray(rawSub)
            ? (rawSub as Record<string, unknown>)
            : null;
      if (filterObj) {
        for (const d of extractSubscriptionDependencies(filterObj as Parameters<typeof extractSubscriptionDependencies>[0])) {
          if (d.toKind === 'app' && d.toId !== manifest.id) deps.add(d.toId);
        }
      }
    }
    for (const childSpec of spec?.childTables ?? []) {
      for (const childRow of rec.children[childSpec.table] ?? []) {
        for (const cc of childSpec.codeColumns ?? ['code']) {
          const raw = childRow[cc];
          if (typeof raw !== 'string' || !raw.trim()) continue;
          const s = scanTypeScriptSource(raw, `${cc}.ts`);
          for (const a of s.appDeps) if (a !== manifest.id) deps.add(a);
        }
      }
    }
  }

  return [...deps].sort();
}

await mkdir(join(REGISTRY_DIR, 'system'), { recursive: true });
await mkdir(join(REGISTRY_DIR, 'apps'), { recursive: true });

const specMap = await collectRecordSpecs(REGISTRY_DIR);
const index = await buildRegistryIndexFromDir(
  REGISTRY_DIR,
  (files) => parseManifest(files),
  (bundle, manifest) => extractBundleDependencies(bundle, manifest, specMap),
  (host, type) => specMap.get(`${host}:${type}`),
);

const indexPath = join(REGISTRY_DIR, 'index.json');
await writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
console.log(
  `Wrote ${indexPath} (${index.items.length} packages: ${index.items.filter((i) => i.tier === 'system').length} system, ${index.items.filter((i) => i.tier === 'app').length} community/topic)`,
);
