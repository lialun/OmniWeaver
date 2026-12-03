export interface SkillDocument {
  name: string;
  description: string;
  metadata: Record<string, string>;
  content: string;
}
export interface SkillEntry extends SkillDocument {
  id: string;
  files: string[];
}
export function parseSkill(text: string): SkillDocument;
export function metadataList(skill: SkillDocument, name: string): string[];
export function safeSkillPath(root: string, id: string, path?: string): string;
export function readSkillFile(
  root: string,
  id: string,
  path?: string,
): {
  id: string;
  path: string;
  content: string;
  contentType: string;
  bytes: number;
};
export function skillCatalog(root: string): SkillEntry[];
