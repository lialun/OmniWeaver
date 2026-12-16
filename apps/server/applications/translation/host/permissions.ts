// Static server permissions. Never accepted from an application release.
export const permissions = {
  limits: {},
  groups: {
    settings: ['settings_translation_set'],
    'runs-items': ['items_translation_status', 'items_translation_statuses'],
    tasks: ['task_article_translation_input', 'task_article_translation_save'],
  },
};
export const translationInputTool = 'task_article_translation_input';
export const translationSaveTool = 'task_article_translation_save';
export const translationStatusTool = 'items_translation_status';
export const translationStatusesTool = 'items_translation_statuses';

export function validWorkflowSelection(tools: string[]) {
  return (
    tools.includes(translationInputTool) === tools.includes(translationSaveTool)
  );
}
// Keep historical grants frozen when adding new workflow capabilities.
export const legacyWorkflowTools = [
  translationInputTool,
  translationSaveTool,
  translationStatusTool,
  translationStatusesTool,
];
export const workflowTools = {
  [translationInputTool]: { owner: 'translation', documentEvent: true },
  [translationSaveTool]: { owner: 'translation', documentEvent: true },
  [translationStatusTool]: { owner: 'translation' },
  [translationStatusesTool]: { owner: 'translation' },
} as const;
