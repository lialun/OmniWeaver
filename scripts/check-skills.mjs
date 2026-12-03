#!/usr/bin/env node
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  parseSkill,
  metadataList,
  readSkillFile,
} from '../apps/server/src/ai/skills.mjs';

export function checkSkills(root, options = {}) {
  const failures = [];
  const seen = new Map();
  const skills = [];
  const rootPath = realpathSync(root);
  const inside = (target) => {
    const rel = relative(rootPath, target);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
  };
  for (const category of ['operator', 'developer']) {
    const base = join(root, 'skills', category);
    if (!existsSync(base)) {
      failures.push(`${base}: missing skill source`);
      continue;
    }
    for (const id of readdirSync(base)) {
      const dir = join(base, id);
      if (lstatSync(dir).isSymbolicLink()) {
        failures.push(`${dir}: skill directories must not be symlinks`);
        continue;
      }
      if (!lstatSync(dir).isDirectory()) continue;
      const file = join(dir, 'SKILL.md');
      if (!existsSync(file)) {
        failures.push(`${dir}: missing SKILL.md`);
        continue;
      }
      if (seen.has(id))
        failures.push(
          `${file}: skill id ${id} is also defined in ${seen.get(id)}`,
        );
      else seen.set(id, category);
      let skill;
      try {
        skill = parseSkill(readSkillFile(base, id).content);
      } catch (error) {
        failures.push(`${file}: ${error.message}`);
        continue;
      }
      if (skill.name !== id)
        failures.push(`${file}: name must match directory (${id})`);
      skills.push({ id, category, base, dir, file, ...skill });
      function walk(path) {
        for (const name of readdirSync(path)) {
          const full = join(path, name);
          const info = lstatSync(full);
          if (info.isSymbolicLink()) {
            failures.push(`${full}: symlinks are not allowed inside skills`);
            continue;
          }
          if (info.isDirectory()) {
            walk(full);
            continue;
          }
          if (!full.endsWith('.md')) continue;
          // Ignore fenced examples when validating actual Markdown links.
          const text = readFileSync(full, 'utf8').replace(
            /^```[^\n]*\n[\s\S]*?^```\s*$/gm,
            '',
          );
          for (const match of text.matchAll(/\[[^\]]*\]\((<?[^)]+>?)\)/g)) {
            const href = match[1].replace(/^<|>$/g, '').split(/[?#]/, 1)[0];
            if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
            const target = resolve(dirname(full), decodeURIComponent(href));
            if (!existsSync(target) || !inside(realpathSync(target)))
              failures.push(`${full}: broken or unsafe local link ${href}`);
          }
        }
      }
      walk(dir);
    }
  }
  const toolNames = new Set(options.tools ?? []);
  for (const skill of skills) {
    for (const name of metadataList(skill, 'omniweaver-tools'))
      if (!toolNames.has(name))
        failures.push(`${skill.id}: unknown OmniWeaver tool ${name}`);
    for (const ref of metadataList(skill, 'omniweaver-references')) {
      const separator = ref.indexOf(':');
      const id = ref.slice(0, separator),
        path = ref.slice(separator + 1);
      const target = skills.find(
        (s) => s.category === 'operator' && s.id === id,
      );
      try {
        if (separator < 1 || !target) throw new Error('missing owner');
        readSkillFile(target.base, id, path);
      } catch {
        failures.push(
          `${skill.id}: missing or unsafe OmniWeaver reference ${ref}`,
        );
      }
    }
  }
  for (const entry of options.guidance ?? []) {
    if (!entry.skills?.length && !entry.reason)
      failures.push(`${entry.tool}: missing guidance decision`);
    for (const id of entry.skills ?? []) {
      const skill = skills.find(
        (s) => s.category === 'operator' && s.id === id,
      );
      if (
        !skill ||
        !metadataList(skill, 'omniweaver-tools').includes(entry.tool)
      )
        failures.push(`${entry.tool}: missing Skill guidance ${id}`);
    }
  }
  const config = join(root, 'opencode.json');
  if (
    existsSync(config) &&
    Object.hasOwn(JSON.parse(readFileSync(config, 'utf8')), 'skills')
  )
    failures.push(
      'opencode.json: per-agent skills config is not allowed; use npm run skills:sync',
    );
  return { failures, skillCount: seen.size };
}

export function checkGeneratedEntries(root) {
  const failures = [];
  const sources = new Map();
  for (const category of ['operator', 'developer']) {
    const base = join(root, 'skills', category);
    if (!existsSync(base)) continue;
    for (const id of readdirSync(base))
      if (existsSync(join(base, id, 'SKILL.md')))
        sources.set(id, join(base, id));
  }
  function compare(source, target) {
    if (!existsSync(target)) return false;
    const info = lstatSync(source);
    if (!info.isDirectory())
      return (
        lstatSync(target).isFile() &&
        readFileSync(source).equals(readFileSync(target))
      );
    const a = readdirSync(source).sort(),
      b = readdirSync(target).sort();
    return (
      a.join('\n') === b.join('\n') &&
      a.every((name) => compare(join(source, name), join(target, name)))
    );
  }
  for (const dir of ['.agents/skills', '.claude/skills']) {
    try {
      if (
        !sources.size ||
        [...sources].some(
          ([id, source]) => !compare(source, join(root, dir, id)),
        )
      )
        failures.push(
          `SKILL_ENTRIES_MISSING: run npm run skills:sync, then reload; ${dir} is missing or stale`,
        );
    } catch {
      failures.push(
        `SKILL_ENTRIES_MISSING: run npm run skills:sync, then reload; ${dir} is invalid`,
      );
    }
  }
  return failures;
}

async function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const { createPlatformTools } =
    await import('../apps/server/src/ai/tools/index.ts');
  // Definition construction performs no I/O or business operation.
  const tools = createPlatformTools({});
  const result = checkSkills(root, {
    tools: tools.definitions().map((t) => t.name),
    guidance: tools.entries().map((t) => ({ tool: t.name, ...t.guidance })),
  });
  result.failures.push(...checkGeneratedEntries(root));
  for (const failure of result.failures)
    console.error(`SKILL_INVALID: ${failure}`);
  if (result.failures.length) process.exitCode = 1;
  else console.log(`Skills checked: ${result.skillCount}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
