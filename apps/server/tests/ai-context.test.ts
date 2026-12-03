import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  writeFile,
  copyFile,
  rm,
  symlink,
  unlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  chatContext,
  defaultSkillsRoot,
  operatorContext,
  readPrompt,
  readOperatorSkill,
  repairContext,
  researchContext,
  repairReferences,
} from '../src/ai/context.ts';
import { parseSkill } from '../src/ai/skills.mjs';

test('Chat uses the overview plus a Skill catalog; prompt failure cannot silently drop rules', async () => {
  const context = await operatorContext();
  const chat = await chatContext();
  const topicResearch = context.skills.find(
    (skill) => skill.id === 'omniweaver-topic-research',
  );
  assert.ok(
    topicResearch,
    'topic research must be discoverable in the operator catalog',
  );
  const overview = context.skills.find(
    (skill) => skill.id === 'omniweaver-overview',
  )!;
  assert.ok(chat.content.includes(overview.content));
  assert.deepEqual(
    context.requiredReferences.map((file) => file.path),
    ['references/architecture.md', 'references/source-standard.md'],
  );
  for (const reference of context.requiredReferences) {
    for (const scene of [chat, await researchContext()])
      assert.ok(scene.content.includes(reference.content));
  }
  const repair = await repairContext();
  assert.ok(repair.content.includes(context.requiredReferences.find(file=>file.path==='references/source-standard.md')!.content));
  for(const reference of repairReferences)assert.ok(repair.content.includes(reference.path));
  assert.ok(!repair.content.includes(context.requiredReferences.find(file=>file.path==='references/architecture.md')!.content),'specialist manuals load only when needed');
  for (const skill of context.skills)
    assert.ok(chat.content.includes(`${skill.id}: ${skill.description}`));
  const addSource = context.skills.find(
    (skill) => skill.id === 'omniweaver-add-source',
  )!;
  assert.equal(
    chat.content.includes(addSource.content),
    false,
    'task Skills must load on demand',
  );
  assert.equal(chat.content.includes(topicResearch.content), false);
  assert.ok(!chat.content.includes('platform-operator.md'));
  assert.match(chat.content, /## Chat language/);
  // Default state: nothing has been saved; mirror the user, offer once on
  // supported mismatches, and stay silent for unsupported languages.
  assert.match(chat.content, /No language preference has been saved yet/);
  assert.match(chat.content, /Mirror the user's message language/);
  assert.match(chat.content, /settings_language_set/);
  assert.match(chat.content, /at most one brief offer/);
  assert.match(chat.content, /never mention language switching/);
  assert.match(chat.content, /never a silent switch/);
  const explicitChat = await chatContext(undefined, undefined, {
    language: 'en',
    explicit: true,
  });
  assert.match(explicitChat.content, /explicitly configured to `en`/);
  assert.match(explicitChat.content, /never ask about language preferences/i);
  await assert.rejects(
    readPrompt('base', '/nonexistent/omniweaver'),
    (e: unknown) =>
      Boolean(
        e &&
        typeof e === 'object' &&
        'code' in e &&
        e.code === 'AGENT_PROMPT_MISSING',
      ),
  );
});
test('background contexts load shared methods without interactive management and fail if required methods are missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ow-background-context-'));
  const topic = 'omniweaver-topic-research';
  const repair = 'omniweaver-repair-source';
  const overview = 'omniweaver-overview';
  try {
    for (const id of [topic, repair, overview])
      await mkdir(join(root, id, 'references'), { recursive: true });
    await writeFile(
      join(root, topic, 'SKILL.md'),
      'interactive topic management',
    );
    await writeFile(
      join(root, repair, 'SKILL.md'),
      'interactive source commits',
    );
    const method = join(root, topic, 'references', 'research-method.md');
    const diagnosis = join(root, repair, 'references', 'diagnosis.md');
    await writeFile(method, 'shared source selection method');
    await writeFile(diagnosis, 'shared failure diagnosis method');
    for (const path of [
      'architecture.md',
      'source-standard.md',
      'research.md',
      'error-codes.md',
      'collector.md',
      'sdk-standard.md',
    ])
      await writeFile(
        join(root, overview, 'references', path),
        `shared ${path}`,
      );

    const research = await researchContext(root);
    const repairRun = await repairContext(root);
    for (const context of [research, repairRun]) {
      assert.equal(
        context.content.includes('interactive topic management'),
        false,
      );
      assert.equal(
        context.content.includes('interactive source commits'),
        false,
      );
      assert.ok(context.content.includes('shared source-standard.md'));
      assert.ok(context.content.includes('references/architecture.md') || context.content.includes('shared architecture.md'));
    }
    assert.ok(research.content.includes('shared source selection method'));
    assert.ok(repairRun.content.includes('shared failure diagnosis method'));

    await unlink(method);
    await assert.rejects(researchContext(root), {
      code: 'SKILL_FILE_UNAVAILABLE',
    });
    await unlink(diagnosis);
    await assert.rejects(repairContext(root), {
      code: 'SKILL_FILE_UNAVAILABLE',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a reference read under the wrong Skill identifies its catalog owner without substituting guidance', () => {
  assert.throws(
    () => readOperatorSkill(defaultSkillsRoot, 'omniweaver-add-source', 'references/research.md'),
    (error: unknown) => {
      const value = error as { code: string; message: string };
      assert.equal(value.code, 'SKILL_FILE_UNAVAILABLE');
      assert.match(value.message, /owner Skill ID: omniweaver-overview/);
      assert.ok(!value.message.includes(defaultSkillsRoot));
      return true;
    },
  );
  assert.ok(readOperatorSkill(defaultSkillsRoot, 'omniweaver-overview', 'references/research.md').content.length > 0);
});

test('all AI entry points reject missing or empty required architecture and source guidance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ow-required-guidance-'));
  const sourceRoot = new URL('../../../skills/operator/', import.meta.url);
  const overview = 'omniweaver-overview';
  try {
    for (const id of [
      overview,
      'omniweaver-topic-research',
      'omniweaver-repair-source',
    ]) {
      await mkdir(join(root, id, 'references'), { recursive: true });
      await copyFile(
        new URL(`${id}/SKILL.md`, sourceRoot),
        join(root, id, 'SKILL.md'),
      );
    }
    for (const [id, paths] of [
      [
        overview,
        [
          'architecture.md',
          'source-standard.md',
          'research.md',
          'error-codes.md',
          'collector.md',
          'sdk-standard.md',
        ],
      ],
      ['omniweaver-topic-research', ['research-method.md']],
      ['omniweaver-repair-source', ['diagnosis.md']],
    ] as const) {
      for (const path of paths)
        await copyFile(
          new URL(`${id}/references/${path}`, sourceRoot),
          join(root, id, 'references', path),
        );
    }
    for (const path of ['architecture.md', 'source-standard.md']) {
      const target = join(root, overview, 'references', path);
      for (const content of [undefined, ' \n']) {
        if (content === undefined) await unlink(target);
        else await writeFile(target, content);
        for (const load of [
          operatorContext,
          chatContext,
          repairContext,
          researchContext,
        ])
          await assert.rejects(load(root), { code: 'SKILL_FILE_UNAVAILABLE' });
      }
      await copyFile(
        new URL(`${overview}/references/${path}`, sourceRoot),
        target,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('standard YAML metadata accepts strings and rejects duplicate keys and list metadata', () => {
  assert.equal(
    parseSkill(
      '---\nname: test\ndescription: >\n  Example task\nmetadata:\n  omniweaver-tools: sources_list sources_get\n---\n# Test',
    ).metadata['omniweaver-tools'],
    'sources_list sources_get',
  );
  assert.throws(() =>
    parseSkill('---\nname: test\nname: duplicate\ndescription: test\n---'),
  );
  assert.throws(() =>
    parseSkill(
      '---\nname: test\ndescription: test\nmetadata:\n  omniweaver-tools: [sources_list]\n---',
    ),
  );
});
test('Skill reader rejects directory and leaf symlinks and cross-skill traversal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ow-context-'));
  try {
    await mkdir(join(root, 'alpha'));
    await mkdir(join(root, 'beta'));
    await writeFile(join(root, 'alpha', 'SKILL.md'), 'example');
    await writeFile(join(root, 'beta', 'secret.md'), 'must not escape');
    await symlink(join(root, 'beta'), join(root, 'alpha', 'linked'));
    await symlink(
      join(root, 'beta', 'secret.md'),
      join(root, 'alpha', 'secret.md'),
    );
    for (const path of ['linked/secret.md', 'secret.md', '../beta/secret.md'])
      assert.throws(() => readOperatorSkill(root, 'alpha', path), (error: unknown) => {
        const value = error as { code: string; message: string };
        assert.equal(value.code, 'INVALID_PATH');
        assert.ok(!value.message.includes(root));
        assert.ok(!value.message.includes('must not escape'));
        return true;
      });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
