import { CollectionError } from '@omniweaver/collector-engine';
import type { PromptSource } from '../ai/context.ts';
import {
  loadGuidance,
  serializeGuidance,
  type Scene,
  type MethodSource,
} from '../ai/guidance.ts';
import type { SettingsStore } from '../persistence/settings.ts';
import { serializePolicies } from '../policies/service.ts';

// Take the same short read boundary as an application update. No execution,
// model call or external review runs inside it. The returned function serves
// only the captured text, even if a release changes before a late review.
export function captureProgram<T>(
  options: {
    settingsStore?: SettingsStore;
    promptsRoot?: PromptSource;
    methodBodies?: MethodSource;
  },
  scenes: readonly Scene[],
  readPolicies: () => Promise<T>,
) {
  const { settingsStore, promptsRoot } = options;
  async function read() {
    const prompts = new Map<Scene, string>();
    if (typeof promptsRoot === 'function') {
      for (const scene of scenes) prompts.set(scene, await promptsRoot(scene));
    }
    const captured: PromptSource | undefined =
      typeof promptsRoot === 'function'
        ? async (scene) => {
            const text = prompts.get(scene);
            if (!text) throw new CollectionError('AGENT_PROMPT_MISSING');
            return text;
          }
        : promptsRoot;
    const guidance = await loadGuidance(settingsStore, options.methodBodies);
    const policies = await readPolicies();
    return { promptsRoot: captured, guidance, policies };
  }
  if (!settingsStore) return read();
  return serializePolicies(settingsStore, () =>
    serializeGuidance(settingsStore, read),
  );
}
