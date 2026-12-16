/** Starter for a new management page. No records or saved pages are exposed. */
export type Input = {
  section: 'sources' | 'tasks' | 'research';
  language: 'zh' | 'en';
};
/** Plain markup and styles. The host binds the requested entry and recovery link. */
export type Decision = { name: string; html: string; css: string };
