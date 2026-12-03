import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  checkSkills,
  checkGeneratedEntries,
} from '../../../scripts/check-skills.mjs';

const skill = (name: string) =>
  `---\nname: ${name}\ndescription: test skill ${name}\n---\n\n# ${name}\n`;

async function fixture(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'omniweaver-skills-'));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  return root;
}

const base = {
  'skills/operator/alpha/SKILL.md': skill('alpha'),
  'skills/developer/beta/SKILL.md': skill('beta'),
};

test('valid fixture passes and counts both sources', async () => {
  const root = await fixture(base);
  try {
    const result = checkSkills(root);
    assert.deepEqual(result.failures, []);
    assert.equal(result.skillCount, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Regression guard: this rule was silently removed from the script once, so it
// must fail loudly if it disappears again.
test('a skill id defined in both sources is rejected', async () => {
  const root = await fixture({
    'skills/operator/alpha/SKILL.md': skill('alpha'),
    'skills/developer/alpha/SKILL.md': skill('alpha'),
  });
  try {
    const { failures } = checkSkills(root);
    assert.ok(
      failures.some((item) => item.includes('also defined in')),
      JSON.stringify(failures),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('symlinks inside skills are rejected', async () => {
  const root = await fixture(base);
  try {
    if (process.platform === 'win32') return;
    await symlink(
      join(root, 'skills/operator/alpha'),
      join(root, 'skills/developer/linked'),
    );
    const { failures } = checkSkills(root);
    assert.ok(
      failures.some((item) => item.includes('must not be symlinks')),
      JSON.stringify(failures),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('per-agent skill config is rejected', async () => {
  const root = await fixture({
    ...base,
    'opencode.json': JSON.stringify({ skills: ['./skills/operator'] }),
  });
  try {
    const { failures } = checkSkills(root);
    assert.ok(
      failures.some((item) => item.includes('per-agent skills config')),
      JSON.stringify(failures),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a skill directory without SKILL.md is rejected', async () => {
  const root = await fixture({
    ...base,
    'skills/operator/broken/notes.md': 'not a skill',
  });
  try {
    const { failures } = checkSkills(root);
    assert.ok(
      failures.some((item) => item.includes('missing SKILL.md')),
      JSON.stringify(failures),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Skill tool and shared-reference metadata must resolve', async () => {
  const metadataSkill = `---
name: alpha
description: test skill alpha
metadata:
  omniweaver-tools: "sources_list sources_get"
  omniweaver-references: "shared:references/source-standard.md"
---
# alpha
`;
  const root = await fixture({
    'skills/operator/alpha/SKILL.md': metadataSkill,
    'skills/operator/shared/SKILL.md': skill('shared'),
    'skills/operator/shared/references/source-standard.md': 'Source standard',
    'skills/developer/beta/SKILL.md': skill('beta'),
    'apps/server/src/mcp/server.ts': `add(\n  'sources_list',\n);\nadd(\n  'sources_get',\n);`,
  });
  try {
    const { failures } = checkSkills(root, {
      tools: ['sources_list', 'sources_get'],
    });
    assert.deepEqual(failures, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Skill metadata rejects stale tools and missing references', async () => {
  const root = await fixture({
    'skills/operator/alpha/SKILL.md': `---
name: alpha
description: test skill alpha
metadata:
  omniweaver-tools: "sources_removed"
  omniweaver-references: "missing:references/source-standard.md"
---
# alpha
`,
    'skills/developer/beta/SKILL.md': skill('beta'),
    'apps/server/src/mcp/server.ts': `add(\n  'sources_list',\n);`,
  });
  try {
    const { failures } = checkSkills(root);
    assert.ok(
      failures.some((item) => item.includes('unknown OmniWeaver tool')),
    );
    assert.ok(failures.some((item) => item.includes('OmniWeaver reference')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('broken local markdown links are rejected', async () => {
  const root = await fixture({
    ...base,
    'skills/operator/alpha/SKILL.md': `${skill('alpha')}\n[missing](references/missing.md)\n`,
  });
  try {
    const { failures } = checkSkills(root);
    assert.ok(
      failures.some((item) => item.includes('broken or unsafe local link')),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('missing guidance decision and unsafe shared references fail before publishing guidance', async () => {
  const root = await fixture({
    ...base,
    'skills/operator/alpha/SKILL.md': `---\nname: alpha\ndescription: test\nmetadata:\n  omniweaver-references: alpha:../beta/SKILL.md\n---\n`,
  });
  try {
    const { failures } = checkSkills(root, {
      guidance: [
        { tool: 'sources_create', skills: ['alpha'] },
        { tool: 'new_action' },
      ],
    });
    assert.ok(failures.some((v) => v.includes('unsafe OmniWeaver reference')));
    assert.ok(failures.some((v) => v.includes('missing guidance decision')));
    assert.ok(failures.some((v) => v.includes('missing Skill guidance')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Skill metadata remains valid for single-quoted YAML and block scalars', async () => {
  const root = await fixture({
    ...base,
    'skills/operator/alpha/SKILL.md': `---\nname: alpha\ndescription: test\nmetadata:\n  omniweaver-tools: 'sources_list'\n  omniweaver-references: >\n    alpha:references/guide.md\n---\n`,
    'skills/operator/alpha/references/guide.md': 'guide',
  });
  try {
    assert.deepEqual(
      checkSkills(root, { tools: ['sources_list'] }).failures,
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('generated copy entries must include current reference files, not only SKILL.md', async () => {
  const root = await fixture({
    ...base,
    'skills/operator/alpha/references/shared.md': 'current guidance',
    '.agents/skills/alpha/SKILL.md': skill('alpha'),
    '.agents/skills/beta/SKILL.md': skill('beta'),
    '.agents/skills/alpha/references/shared.md': 'stale guidance',
    '.claude/skills/alpha/SKILL.md': skill('alpha'),
    '.claude/skills/beta/SKILL.md': skill('beta'),
    '.claude/skills/alpha/references/shared.md': 'current guidance',
  });
  try {
    const failures = checkGeneratedEntries(root);
    assert.equal(failures.length, 1);
    assert.ok(failures[0].includes('.agents/skills'));
    await writeFile(
      join(root, '.agents/skills/alpha/references/shared.md'),
      'current guidance',
    );
    assert.deepEqual(checkGeneratedEntries(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
