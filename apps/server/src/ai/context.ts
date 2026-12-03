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
export async function readPrompt(
  name:
    | 'base'
    | 'chat'
    | 'topic'
    | 'repair'
    | 'research'
    | 'research-guidance'
    | 'research-topic-plan'
    | 'research-assessment'
    | 'research-channel-review'
    | 'research-progress'
    | 'research-authoring'
    | 'research-plan'
    | 'research-content-review'
    | 'research-collector-review',
  root = defaultPromptsRoot,
) {
  try {
    const content = await readFile(join(root, `${name}.md`), 'utf8');
    if (!content.trim()) throw new Error('empty prompt');
    return content;
  } catch {
    throw new CollectionError(
      'AGENT_PROMPT_MISSING',
      `Required prompt missing: ${name}`,
    );
  }
}
export function readOperatorSkill(root: string, id: string, path = 'SKILL.md') {
  try {
    return readSkillFile(root, id, path);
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
export function operatorSkills(root = defaultSkillsRoot) {
  try {
    return skillCatalog(root);
  } catch {
    throw new CollectionError(
      'SKILL_INVALID',
      'Operator Skill catalog is invalid',
    );
  }
}
function requiredReferences(root: string) {
  return ['architecture.md', 'source-standard.md'].map((path) => {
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
export async function operatorContext(
  root = defaultSkillsRoot,
  promptsRoot = defaultPromptsRoot,
) {
  const skills = operatorSkills(root).map(
    ({ id, description, content, files }) => ({
      id,
      description,
      content,
      files,
    }),
  );
  return {
    base: await readPrompt('base', promptsRoot),
    skills,
    requiredReferences: requiredReferences(root),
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
  promptsRoot = defaultPromptsRoot,
  language: PlatformLanguageState = {
    language: defaultPlatformLanguage,
    explicit: false,
  },
) {
  const skills = operatorSkills(root);
  const overview = readOperatorSkill(root, 'omniweaver-overview').content;
  const scenario = await readPrompt('chat', promptsRoot);
  const catalog = skills
    .map((skill) => `- ${skill.id}: ${skill.description}`)
    .join('\n');
  const content = [
    await readPrompt('base', promptsRoot),
    scenario,
    '## Operator Skills\n\nRead the matching Skill with `skills_read` before complex source, login, SDK or repair work. Do not guess site-specific rules from this catalog alone.\n\n' +
      catalog,
    overview,
    ...requiredReferences(root).map((file) => file.content),
    chatLanguageSection(language),
  ].join('\n\n---\n\n');
  return {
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
  {path:'references/architecture.md', when:'Before changing implementation responsibility or diagnosing a shared-adapter/framework boundary.'},
  {path:'references/research.md', when:'When an entry, domain or API appears moved/blocked and the current official route needs investigation.'},
  {path:'references/error-codes.md', when:'When an SDK or runtime failure code needs interpretation.'},
  {path:'references/collector.md', when:'When exact collector capability behavior is needed beyond the supplied live contract.'},
  {path:'references/sdk-standard.md', when:'When deciding whether a defect belongs in shared protocol code or source composition.'},
] as const;

export async function repairContext(
  root = defaultSkillsRoot,
  promptsRoot = defaultPromptsRoot,
  language: PlatformLanguageState = {
    language: defaultPlatformLanguage,
    explicit: false,
  },
) {
  const core = requiredReferences(root);
  // Validate availability now, without sending unrelated manuals on every turn.
  for (const reference of repairReferences) {
    const file = readOperatorSkill(root, 'omniweaver-overview', reference.path);
    if (!file.content.trim()) throw new CollectionError('SKILL_FILE_UNAVAILABLE', 'Required repair reference is empty');
  }
  const content = [
    await readPrompt('base', promptsRoot),
    await readPrompt('repair', promptsRoot),
    readOperatorSkill(
      root,
      'omniweaver-repair-source',
      'references/diagnosis.md',
    ).content,
    core.find(reference => reference.path === 'references/source-standard.md')!.content,
    'Conditional references: read the applicable file with skills_read({id:"omniweaver-overview",path}) when its condition applies. Full current files remain available; do not guess missing guidance.\n'
      + repairReferences.map(reference => `${reference.path}: ${reference.when}`).join('\n'),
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
  promptsRoot = defaultPromptsRoot,
) {
  const content = [
    await readPrompt('base', promptsRoot),
    await readPrompt('research', promptsRoot),
    readOperatorSkill(
      root,
      'omniweaver-topic-research',
      'references/research-method.md',
    ).content,
    ...requiredReferences(root).map((file) => file.content),
  ].join('\n\n---\n\n');
  return {
    content,
    hash: createHash('sha256').update(content).digest('hex'),
    bytes: Buffer.byteLength(content),
  };
}
