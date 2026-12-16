import { readFileSync, readdirSync, lstatSync, realpathSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep, join } from 'node:path';
import { parse } from 'yaml';

export function parseSkill(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) throw new Error('SKILL_FRONTMATTER_MISSING');
  const meta = parse(match[1], { uniqueKeys: true });
  if (!meta || typeof meta !== 'object' || Array.isArray(meta))
    throw new Error('SKILL_METADATA_INVALID');
  if (
    typeof meta.name !== 'string' ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(meta.name) ||
    meta.name.length > 64
  )
    throw new Error('SKILL_NAME_INVALID');
  if (
    typeof meta.description !== 'string' ||
    !meta.description.trim() ||
    meta.description.length > 1024
  )
    throw new Error('SKILL_DESCRIPTION_INVALID');
  if (
    meta.metadata !== undefined &&
    (!meta.metadata ||
      typeof meta.metadata !== 'object' ||
      Array.isArray(meta.metadata) ||
      Object.values(meta.metadata).some((v) => typeof v !== 'string'))
  )
    throw new Error('SKILL_METADATA_INVALID');
  for (const field of [
    'tools',
    'references',
    'scenarios',
    'version',
    'hash',
    'updatedAt',
  ])
    if (Object.hasOwn(meta, field))
      throw new Error(`SKILL_UNSUPPORTED_FIELD:${field}`);
  return {
    name: meta.name,
    description: meta.description,
    metadata: meta.metadata ?? {},
    content: text,
  };
}

export function metadataList(skill, name) {
  return (skill.metadata[name] ?? '').split(/\s+/).filter(Boolean);
}

function safeSkillPath(root, id, path = 'SKILL.md') {
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) ||
    isAbsolute(path) ||
    path.includes('\\') ||
    path.split('/').some((part) => !part || part === '..' || part === '.')
  )
    throw new Error('INVALID_PATH');
  const base = resolve(root, id);
  const target = resolve(base, path);
  const rel = relative(base, target);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`))
    throw new Error('INVALID_PATH');
  // Reject links at every component, including the Skill directory itself.
  let current = resolve(root);
  for (const component of [id, ...path.split('/')]) {
    current = join(current, component);
    if (lstatSync(current).isSymbolicLink()) throw new Error('INVALID_PATH');
  }
  const realBase = realpathSync(base);
  const realRel = relative(realBase, realpathSync(target));
  if (isAbsolute(realRel) || realRel.startsWith(`..${sep}`) || realRel === '..')
    throw new Error('INVALID_PATH');
  return target;
}

export function readSkillFile(root, id, path = 'SKILL.md') {
  const target = safeSkillPath(root, id, path);
  if (!lstatSync(target).isFile()) throw new Error('SKILL_FILE_NOT_FOUND');
  const buffer = readFileSync(target);
  const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  if (content.includes('\0')) throw new Error('SKILL_FILE_UNSUPPORTED');
  return {
    id,
    path,
    content,
    contentType: path.endsWith('.md')
      ? 'text/markdown; charset=utf-8'
      : 'text/plain; charset=utf-8',
    bytes: buffer.length,
  };
}

export function skillCatalog(root, include = () => true) {
  return readdirSync(root)
    .filter((id) => include(id))
    .sort()
    .map((id) => {
      const dir = resolve(root, id);
      if (lstatSync(dir).isSymbolicLink()) throw new Error('SKILL_SYMLINK');
      if (!lstatSync(dir).isDirectory()) return undefined;
      const skill = parseSkill(readSkillFile(root, id).content);
      if (skill.name !== id) throw new Error('SKILL_NAME_MISMATCH');
      const files = [];
      function walk(dirPath, prefix = '') {
        for (const file of readdirSync(dirPath).sort()) {
          const full = join(dirPath, file);
          if (lstatSync(full).isSymbolicLink())
            throw new Error('SKILL_SYMLINK');
          const name = prefix + file;
          if (lstatSync(full).isDirectory()) walk(full, name + '/');
          else files.push(name);
        }
      }
      walk(dir);
      return { id, ...skill, files };
    })
    .filter(Boolean);
}
