# AI Assistant Channels (`agent.channel`) & Tool Cards (`agent.tool_ui`)

## 1. Trigger & Scope
Use this guide when integrating an app with the AI Assistant via `agent.channel` (conversation filter tab, channel policies, and starter card) or `agent.tool_ui` (deterministic structured cards rendered below tool calls).
- **Do NOT** hardcode app-specific rules inside `agent/index.ts` or ask LLMs to emit raw UI JSON.
- **Do NOT** pass commands like `autoSend=true` in URLs; use `open_channel_thread` + async background execution returning `{ conversationId, navigate }`.

## 2. Channel Extension Contract (`agent.channel`)
Declare in `manifest.json` under `contributes.extensions`:
```json
{ "id": "channel", "point": "agent.channel", "order": 20, "action": "channel_meta" }
```
Return an object (with `LocalizedText` fields for user-visible copy and **English** for internal LLM addons):
```ts
export async function channel_meta() {
  return {
    id: 'my_channel',
    icon: '🛠️',
    order: 20,
    title: { en: 'My Channel', 'zh-CN': 'Localized label' },
    description: { en: 'Short description', 'zh-CN': 'Localized description' },
    // Optional DIP policies enforced generically by agent:
    blockedActions: ['my_app.recursive_entry'],
    suppressDefaultUiHints: true,
    systemPromptAddon: 'Concise English instructions appended only inside this channel.',
    maxRoundsWrapUpPrompt: 'Concise English wrap-up instructions when tool rounds finish.',
    starterPrompt: {
      icon: '🛠️',
      title: { en: 'Quick start', 'zh-CN': 'Localized starter title' },
      desc: { en: 'What this starter does.', 'zh-CN': 'Localized starter description.' },
      prompt: { en: 'User prompt text', 'zh-CN': 'Localized starter prompt' },
    },
  };
}
```
Notice how apps can contribute channels whether or not they also have a sidebar page (for example, `repair` is headless while `discover` has its own sidebar workbench and calls `discover.explore`).

## 3. Tool Card Contract (`agent.tool_ui`)
Return `null` for action IDs outside your app; otherwise return a declarative `AgentCustomCard`:
```ts
export interface AgentCustomCard {
  title: string;
  subtitle?: string;
  status?: { tone: 'ok' | 'warn' | 'error' | 'info'; label: string };
  summaryMarkdown?: string;
  steps?: Array<{ stepId?: string; title: string; status: 'ok' | 'skip' | 'warn' | 'error' | 'running'; detail?: string }>;
  changes?: Array<{ field: string; before: string; after: string }>;
  items?: Array<{ title: string; url?: string | null; meta?: string; excerpt?: string }>;
  actions?: Array<
    | { label: LocalizedText; tone?: 'primary' | 'danger' | 'default'; pendingLabel?: LocalizedText; action: string; input?: Record<string, unknown> }
    | { label: LocalizedText; tone?: 'primary' | 'default'; modal: { appId: string; entry: string; params?: Record<string, unknown> } }
    | { label: LocalizedText; tone?: 'default'; navigate: { route: string; params?: Record<string, unknown> } }
    | { label: LocalizedText; tone?: 'default'; prompt: string }
  >;
}
```

## 4. Background Streaming & Thread Anchors
- Use `open_channel_thread(ctx, { channel, title, triggerSummary, systemPrompt, markLive: true })` to create the thread with a persistent `agent_conversations.system_prompt` anchor and clean user bubble.
- Stream progress using `agent.stream.<conversationId>` (handled automatically by `chat_send`) or `emit_tool_progress` for non-LLM tasks.
- Always call `open_channel_thread(..., { conversationId, markLive: false })` in a `finally`/completion path so the UI releases the active-run composer lock.
- Check live run status from external apps via `is_run_active(ctx, { conversationId })`.

## 5. Verification
Run `app_check` on your app, confirm zero warnings, and verify channel tabs and starter cards render in both `en` and `zh-CN`.
