import {promptOwner} from '../applications/packages.ts';
import { type Applications, skillAvailable } from '../applications/catalog.ts';
import {
  methodFiles,
  type Scene,
  type loadGuidance,
  sceneContent,
  instanceSkills,
} from './guidance.ts';
type Guidance = Awaited<ReturnType<typeof loadGuidance>>;
import { CollectionError } from '@omniweaver/collector-engine';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultPlatformLanguage,
  type PlatformLanguage,
  type PlatformLanguageState,
} from '../persistence/settings.ts';
import { readSkillFile, skillCatalog } from './skills.mjs';

export const defaultSkillsRoot = fileURLToPath(
  new URL('../../../../skills/operator/', import.meta.url),
);
export const defaultPromptsRoot = fileURLToPath(
  new URL('./prompts/', import.meta.url),
);
export type PromptSource = string | ((name: Scene) => Promise<string>);
export async function readPrompt(
  name: Scene | 'base',
  root:PromptSource = defaultPromptsRoot,
  guidance: Guidance = [],
) {
  try {
    const owner=promptOwner(name);
    const content = owner && name!=='base' && typeof root==='function'
      ? await root(name)
      : await readFile(join(typeof root==='string' && root!==defaultPromptsRoot ? root :
        owner ? join(defaultPromptsRoot,'../../../applications',owner) : defaultPromptsRoot, `${name}.md`), 'utf8');
    if (!content.trim()) throw new Error('empty prompt');
    return name === 'base' ? content : effectivePrompt(name,content,guidance);
  } catch {
    throw new CollectionError(
      'AGENT_PROMPT_MISSING',
      `Required prompt missing: ${name}`,
    );
  }
}
export function effectivePrompt(name: Scene, content: string, guidance: Guidance) {
  const override = guidance.find(item => item.id === name);
  return override?.mode === 'replace' ? override.content : content + sceneContent(guidance, name);
}
function applyMethod(
  content: string,
  id: string,
  path: string,
  guidance: Guidance,
) {
  const key = Object.entries(methodFiles).find(
    ([, target]) => target[0] === id && target[1] === path,
  )?.[0];
  const override = key && guidance.find((item) => item.id === key);
  const installed=key && guidance.defaults?.[key];
  if (!override && !installed) return content;
  const header =
    path === 'SKILL.md'
      ? /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(content)?.[0]
      : '';
  if (header === undefined || !content.slice(header.length).trim())
    throw new Error('SKILL_FILE_UNAVAILABLE');
  if(installed) content=header+installed;
  if(!override)return content;
  return override.mode === 'replace'
    ? header + override.content
    : content + '\n\n' + override.content;
}
export function readOperatorSkill(
  root: string,
  id: string,
  path = 'SKILL.md',
  guidance: Guidance = [],
) {
  try {
    const file = readSkillFile(root, id, path);
    const content = applyMethod(file.content, id, path, guidance);
    return { ...file, content, bytes: Buffer.byteLength(content) };
  } catch (error) {
    const code =
      error instanceof Error && error.message === 'INVALID_PATH'
        ? 'INVALID_PATH'
        : 'SKILL_FILE_UNAVAILABLE';
    if (code === 'INVALID_PATH')
      throw new CollectionError(
        code,
        'Use a valid owner Skill ID and a relative path listed by skills_list',
      );
    let hint =
      'Use skills_list to confirm the owner Skill ID and its listed files. If required guidance is absent, repair the installed files.';
    try {
      // Navigation hints never substitute another file for required guidance.
      const owners =
        path === 'SKILL.md'
          ? []
          : skillCatalog(root)
              .filter((skill) => skill.id !== id && skill.files.includes(path))
              .map((skill) => skill.id);
      if (owners.length)
        hint = `This relative path is listed under owner Skill ID: ${owners.join(', ')}. Confirm the intended owner and read it with that ID; do not read cross-Skill paths.`;
    } catch {
      // Retain the original read failure when the catalog is also unavailable.
    }
    throw new CollectionError(
      code,
      'Requested operator guidance cannot be read. ' + hint,
    );
  }
}
export function operatorSkills(
  root = defaultSkillsRoot,
  guidance: Guidance = [],
  apps?: Applications,
) {
  try {
    return skillCatalog(root, id => skillAvailable(apps, id)).map((skill) => ({
      ...skill,
      files: skill.files.filter(path => skillAvailable(apps, skill.id, path)),
      content: applyMethod(skill.content, skill.id, 'SKILL.md', guidance),
    }));
  } catch {
    throw new CollectionError(
      'SKILL_INVALID',
      'Operator Skill catalog is invalid',
    );
  }
}
function requiredReferences(root: string, apps?: Applications) {
  return (apps?.enabled('collection') === false ? ['architecture.md'] : ['architecture.md', 'source-standard.md']).map((path) => {
    const file = readOperatorSkill(
      root,
      'omniweaver-overview',
      `references/${path}`,
    );
    if (!file.content.trim())
      throw new CollectionError(
        'SKILL_FILE_UNAVAILABLE',
        'Required operator guidance is empty',
      );
    return { skillId: file.id, path: file.path, content: file.content };
  });
}
// The installed manifest controls the operator instructions. A legacy release
// with no chat contribution keeps working without reading a newer disk file.
async function operatorBase(promptsRoot: PromptSource, guidance: Guidance, apps?: Applications) {
  const base = await readPrompt('base', promptsRoot);
  if (!apps) return base;
  const parts = await apps.operatorPrompts();
  const active = apps.list().items.filter(item => item.state === 'enabled').map(item => item.id);
  return [
    base,
    'Enabled applications: ' + (active.join(', ') || 'none') +
      '. Inspect platform_applications_list before suggesting installation. A disabled application cannot be used. Keep existing application choices unless the user requests a change.',
    ...parts.map(({name, body}) => '## ' + name + '\n' + effectivePrompt(name, body, guidance)),
  ].join('\n\n');
}

export async function operatorContext(
  root = defaultSkillsRoot,
  promptsRoot:PromptSource = defaultPromptsRoot,
  guidance: Guidance = [],
  apps?: Applications,
) {
  const skills = operatorSkills(root, guidance, apps).map(
    ({ id, description, content, files }) => ({
      id,
      description,
      content,
      files,
    }),
  );
  return {
    base:
      (await operatorBase(promptsRoot, guidance, apps)) + (apps?.enabled('chat') === false ? '' : sceneContent(guidance, 'chat')),
    skills: [...skills, ...instanceSkills(guidance)],
    requiredReferences: requiredReferences(root, apps),
    contract: {
      tool: 'platform_contract' as const,
      summary:
        'Read the current SDK schemas, capabilities and limits before writing dynamic code.',
    },
  };
}
const languageNames: Record<PlatformLanguage, string> = {
  zh: 'Simplified Chinese (简体中文)',
  en: 'English',
};
export function chatLanguageSection(state: PlatformLanguageState) {
  const name = languageNames[state.language];
  const shared = [
    '',
    'This applies to user-facing reply text only. Tool JSON values, code, field names and identifiers stay English, and database dynamic code artifacts (collectors, auth declarations) never need text translated for the platform.',
  ];
  if (state.explicit) {
    return [
      '## Chat language',
      '',
      `The platform language is explicitly configured to \`${state.language}\` (${name}). This is a saved user preference.`,
      '',
      'Never ask about language preferences and never offer to switch the language — the user has already chosen. Write user-facing reply text in ' +
        name +
        '.',
      ...shared,
    ].join('\n');
  }
  return [
    '## Chat language',
    '',
    'No language preference has been saved yet. The platform display language is the default, Simplified Chinese (`zh`). The platform supports exactly two languages: `zh` (Simplified Chinese) and `en` (English).',
    '',
    "No language questions are asked on conversation start. Mirror the user's message language in reply text; reply in Chinese when the message is Chinese or ambiguous.",
    '',
    'Proceed by these cases:',
    '- The user writes Chinese or is ambiguous: reply in Chinese; no mention of language settings.',
    '- The user writes English: reply in English, and in that same reply make at most one brief offer to save English as the platform language with the `settings_language_set` tool. Do not repeat the offer in that conversation; if the user declines or ignores it, keep mirroring English and move on.',
    '- The user writes any other language: reply in that language and never mention language switching — those languages are not supported platform settings.',
    '- The user states a supported preference (explicitly or unambiguously): treat it as chosen, save it with `settings_language_set`, confirm in one short line, and keep using it without further asks.',
    '',
    'Never claim or save a preference the user has not actually expressed; a mismatch alone only justifies the single offer above, never a silent switch.',
    ...shared,
  ].join('\n');
}

export async function chatContext(
  root = defaultSkillsRoot,
  promptsRoot:PromptSource = defaultPromptsRoot,
  language: PlatformLanguageState = {
    language: defaultPlatformLanguage,
    explicit: false,
  },
  guidance: Guidance = [],
  preferCompact?: (full: string) => boolean,
  apps?: Applications,
) {
  const skills = [...operatorSkills(root, guidance, apps), ...instanceSkills(guidance)];
  const overview = readOperatorSkill(root, 'omniweaver-overview').content;
  const scenario = await readPrompt('chat', promptsRoot, guidance);
  const catalog = skills
    .map((skill) => `- ${skill.id}: ${skill.description}`)
    .join('\n');
  const base = await operatorBase(promptsRoot, guidance, apps);
  const references = requiredReferences(root, apps);
  const full = [
    base,
    scenario,
    '## Operator Skills\n\nRead the matching Skill with `skills_read` before complex source, login, SDK or repair work. Do not guess site-specific rules from this catalog alone.\n\n' +
      catalog,
    overview,
    ...references.map((file) => file.content),
    chatLanguageSection(language),
  ].join('\n\n---\n\n');
  const compact = preferCompact?.(full) ?? false;
  const content = compact
    ? [
        base,
        scenario,
        chatLanguageSection(language),
        '## Limited model context',
        'Use platform_tools_find, platform_tool_describe and platform_tool_call({name,input}) for every business operation. Native tool groups stay collapsed here. Use skills_list and skills_read. Before source or platform authoring, read the matching Skill and the required references below with platform_resources_read, keeping the returned version and stepping through complete ranges. Use small page limits. Do not guess omitted guidance.',
        ...['SKILL.md', ...references.map((file) => file.path)].map(
          (path) => 'omniweaver://skills/omniweaver-overview/' + path,
        ),
        ...instanceSkills(guidance).map(
          (skill) => skill.id + ' — ' + skill.description,
        ),
      ].join('\n\n')
    : full;
  return {
    compact,
    content,
    hash: createHash('sha256').update(content).digest('hex'),
    bytes: Buffer.byteLength(content),
    skills: skills.map((skill) => skill.id),
  };
}
export function repairLanguageSection(state: PlatformLanguageState) {
  const name = languageNames[state.language];
  return [
    '## Output language',
    '',
    `The platform display language is \`${state.language}\` (${name})${
      state.explicit ? ', explicitly saved by the user' : ' (default)'
    }. Write user-visible repair fields — diagnosis, needs_user reasons and operator-facing notes — in ${name}. The JSON repair contract itself does not change: object keys, enum values and code stay exactly as specified.`,
  ].join('\n');
}

/** Available to repair through scoped skills_read; these are not every-turn instructions. */
export const repairReferences = [
  {
    path: 'references/architecture.md',
    when: 'Before changing implementation responsibility or diagnosing a shared-adapter/framework boundary.',
  },
  {
    path: 'references/research.md',
    when: 'When an entry, domain or API appears moved/blocked and the current official route needs investigation.',
  },
  {
    path: 'references/error-codes.md',
    when: 'When an SDK or runtime failure code needs interpretation.',
  },
  {
    path: 'references/collector.md',
    when: 'When exact collector capability behavior is needed beyond the supplied live contract.',
  },
  {
    path: 'references/sdk-standard.md',
    when: 'When deciding whether a defect belongs in shared protocol code or source composition.',
  },
] as const;

export async function repairContext(
  root = defaultSkillsRoot,
  promptsRoot:PromptSource = defaultPromptsRoot,
  language: PlatformLanguageState = {
    language: defaultPlatformLanguage,
    explicit: false,
  },
  guidance: Guidance = [],
) {
  const core = requiredReferences(root);
  // Validate availability now, without sending unrelated manuals on every turn.
  for (const reference of repairReferences) {
    const file = readOperatorSkill(root, 'omniweaver-overview', reference.path);
    if (!file.content.trim())
      throw new CollectionError(
        'SKILL_FILE_UNAVAILABLE',
        'Required repair reference is empty',
      );
  }
  const content = [
    await readPrompt('base', promptsRoot),
    await readPrompt('repair', promptsRoot, guidance),
    readOperatorSkill(
      root,
      'omniweaver-repair-source',
      'references/diagnosis.md',
      guidance,
    ).content,
    core.find(
      (reference) => reference.path === 'references/source-standard.md',
    )!.content,
    'Conditional references: read the applicable file with skills_read({id:"omniweaver-overview",path}) when its condition applies. Full current files remain available; do not guess missing guidance.\n' +
      repairReferences
        .map((reference) => `${reference.path}: ${reference.when}`)
        .join('\n'),
    repairLanguageSection(language),
  ].join('\n\n---\n\n');
  return {
    content,
    hash: createHash('sha256').update(content).digest('hex'),
    bytes: Buffer.byteLength(content),
  };
}

export async function researchContext(
  root = defaultSkillsRoot,
  promptsRoot:PromptSource = defaultPromptsRoot,
  guidance: Guidance = [],
) {
  const content = [
    await readPrompt('base', promptsRoot),
    await readPrompt('research', promptsRoot, guidance),
    readOperatorSkill(
      root,
      'omniweaver-topic-research',
      'references/research-method.md',
      guidance,
    ).content,
    ...requiredReferences(root).map((file) => file.content),
  ].join('\n\n---\n\n');
  return {
    content,
    hash: createHash('sha256').update(content).digest('hex'),
    bytes: Buffer.byteLength(content),
  };
}
