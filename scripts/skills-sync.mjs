#!/usr/bin/env node
/**
 * Generate per-agent skill discovery entry points.
 *
 * Canonical skill content lives only in skills/operator and skills/developer.
 * Agents such as Claude Code and Codex only scan fixed paths (.claude/skills,
 * .agents/skills), so this script mirrors the union of both sources into those
 * paths as links. The result is gitignored: the repository never stores links
 * or copies.
 *
 * Windows note: directory junctions need neither Developer Mode nor
 * administrator rights, so they are used instead of symlinks. If linking is
 * unavailable (exFAT, restricted filesystem), the script falls back to copying.
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sources = ['skills/operator', 'skills/developer'];
const targets = ['.claude/skills', '.agents/skills'];
const windows = process.platform === 'win32';

function collect() {
  const skills = new Map();
  for (const source of sources) {
    const base = join(root, source);
    if (!existsSync(base)) throw new Error(`missing skill source: ${source}`);
    for (const id of readdirSync(base)) {
      const path = join(base, id);
      if (!existsSync(join(path, 'SKILL.md'))) continue;
      if (skills.has(id))
        throw new Error(`skill id ${id} exists in both ${skills.get(id).source} and ${source}`);
      skills.set(id, { id, path, source });
    }
  }
  return [...skills.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function remove(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  // Never recurse through a link or junction: it would delete the real skill.
  if (info.isSymbolicLink()) unlinkSync(path);
  else rmSync(path, { recursive: true, force: true });
}

function place(target, path) {
  try {
    symlinkSync(target, path, windows ? 'junction' : 'dir');
    return windows ? 'junction' : 'symlink';
  } catch {
    cpSync(target, path, { recursive: true });
    return 'copy';
  }
}

const skills = collect();
for (const relative of targets) {
  const base = join(root, relative);
  mkdirSync(base, { recursive: true });
  const placed = new Set();
  for (const skill of skills) {
    const dest = join(base, skill.id);
    remove(dest);
    placed.add(place(skill.path, dest));
  }
  // Drop entries that no longer map to a skill, but leave unrelated local
  // skills alone.
  for (const name of readdirSync(base)) {
    if (skills.some((skill) => skill.id === name)) continue;
    const info = lstatSync(join(base, name), { throwIfNoEntry: false });
    if (info?.isSymbolicLink()) unlinkSync(join(base, name));
  }
  console.log(`${relative}: ${skills.length} skills (${[...placed].join(', ')})`);
}
