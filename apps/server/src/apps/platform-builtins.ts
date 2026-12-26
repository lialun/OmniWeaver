import type { EventBus } from '../events/bus.ts';
import type { GraphService } from '../kernel/graph.ts';
import type { Principal } from '../kernel/principal.ts';
import type { RecordService } from '../kernel/records.ts';
import type { TelemetryService } from '../kernel/telemetry.ts';
import type { ActionDescriptor, DaemonStatusDescriptor, JsonValue, SkillDescriptor } from './contracts.ts';
import type { BundledRecordSpec } from './package.ts';
import { AppError } from './manifest-helpers.ts';

export const BUILTIN_PLATFORM_SKILLS: Array<SkillDescriptor & { content: string }> = [
  {
    uri: 'skill://platform/engineering-principles',
    appId: 'platform',
    appName: 'OmniWeaver Microkernel',
    skillId: 'engineering-principles',
    title: 'Core Architecture & Engineering Guardrails',
    whenToUse:
      'MUST read before creating or modifying any OmniWeaver app, manifest, table schema, UI extension, trigger, or Skill. Covers microkernel boundaries, single App layer, virtual imports, isolation, CQRS, KISS/SOLID, and English-only AI artifacts. Do NOT use for non-OmniWeaver repos.',
    content: `# OmniWeaver Core Architecture & Engineering Principles

> Rules distinguish **[Mandatory]** (enforced by compile-time or runtime gates) from **[Recommended]** (proven design conventions).

## 1. Architecture Model

1. **Microkernel**: The base kernel provides principal isolation, an apt-like DAG (\`platform_edges\`), virtual \`import\` compilation, per-app table/file isolation, 8-field Pub/Sub events, and dual MCP gateways—zero business logic.
2. **Single App Layer**: Everything is a peer **App** (\`platform_apps\`) owning any combination of code, tables, skills, UI, files, and configuration records. Independent user records belong to the protected \`workspace\` container app.
3. **Zero-Config Isolation via Virtual Imports**: \`import { ... } from '@omniweaver/apps/<appId>'\` and \`import ref from '@omniweaver/records/<appId>/<type>/<key>'\` simultaneously wire invocation, DAG edges, and runtime/page allowlists.
4. **KISS, SOLID & Occam's Razor (Hard Anti-Patterns)**:
   - Zero internal backward-compatibility shims or dead code. Version public contracts (\`public: true\` actions, event \`data\`, record types, extension points) with SemVer.
   - **No dual business paths**: Manual clicks and background auto-triggers MUST share a single backend action (supporting \`async: true\` when immediate return is needed).
   - **CQRS routing**: URLs and \`window.omni.navigate\` carry read-only view locators only (e.g. \`channel\`, \`conversationId\`). Never trigger writes or LLM calls via URL parameters on page load.
   - **Unified long-running task flow**: Synchronously create ticket/thread (\`<100ms\`) returning \`{ conversationId, navigate }\`, execute asynchronously, and stream updates by stable \`conversationId\` with mid-flight reconnect.
   - **Reuse before wrapping**: Never re-wrap another app's existing public read/edit/preview/run actions.
   - **System instructions vs user messages**: Keep persistent object anchors in system prompts, per-turn discipline in turn instructions, and user-facing messages concise and human-readable.
5. **Mandatory Language Separation & Language-Agnostic Algorithms**:
   - **ALL AI-facing artifacts MUST be written in English**: MCP instructions, tool titles/descriptions/param descriptions, Skills, and embedded LLM system/task prompts.
   - **ALL user-facing strings MUST use BCP-47 i18n** (\`locales/*.json\`, \`ctx.t\`, \`ctx.localize\`, \`window.omni.i18n\`, \`LocalizedText\`). Never write binary \`isEn ? ... : ...\` branches or hardcode \`'zh-CN'\` in \`toLocaleString\`. See \`platform/i18n-guide\`.
   - **ZERO hardcoded natural-language heuristics**: Text deduplication, mechanical truncation/boilerplate filtering, and reading unveiling MUST use language-agnostic structural algorithms (Unicode \`\\p{L}/\\p{N}/\\p{Script=...}\`, script-normalized semantic density, substring containment, or rendered DOM \`scrollHeight\`) as a single backend/SDK SSOT—NEVER hardcode natural-language phrase regexes (such as localized "read more" or boilerplate word lists), per-language lookup tables, or duplicated frontend HTML heuristics.

## 2. [Mandatory] Kernel-Enforced Rules

1. **No \`kind\` field**: Mark \`library: true\` ONLY for pure stateless libraries (no tables, UI, files, secrets, triggers, or actions).
2. **Single-owner isolation**:
   - **Tables**: \`ctx.db\` accesses only tables declared in \`manifest.tables\` (\`TABLE_NOT_OWNED\`). Separate config definitions from runtime \`*_states\` tables.
   - **Files**: \`ctx.files\` scopes strictly to \`data/files/apps/<appId>/\`. Cross-app file transfer requires \`grant\` + \`importFrom\`. Never leave sidecar \`.json\` metadata files. Serve media via \`/files/apps/<appId>/...\`, and on standalone \`/p/\` pages ALWAYS use \`window.omni.fileUrl(relPath)\`.
   - **Banned imports**: Never import \`node:fs\`, \`child_process\`, \`worker_threads\`, \`pg\`, read \`process.env\`, or use dynamic \`import(var)\`.
   - **Namespaces**: Secrets must use \`<appId>:*\` / \`<appId>_*\`; events must use \`<appId>.*\`.
3. **Action vs Trigger Signature Trap**:
   - \`manifest.actions[]\` handlers receive \`(ctx: AppContext, input: TInput)\`.
   - \`manifest.triggers.*\` handlers receive \`(ctx: AppContext)\` ONLY—read trigger payload from \`ctx.input\`!
4. **8-Field Event Envelope**: \`{ id, time, type, app, record, origin, trace, data }\`. Subscribing to header fields (\`type/app/record/origin\`) creates DAG edges; \`data.*\` filters messages at runtime only.
5. **Zero Cross-App Hardcoding in UI**: \`CROSS_APP_UI_ACTION_FORBIDDEN\` and \`CROSS_APP_UI_NAVIGATE_FORBIDDEN\` block hardcoded \`omni.action('other.*')\` and \`omni.navigate('app:other:...')\` in \`ui/*.html\`. Use \`extensionPoints\`, \`window.omni.mountControls\`, \`window.omni.extensionBlocks\`, \`window.omni.mountSections\`, or \`window.omni.openModal\`.
6. **Exact Handler Exports**: Every action declared in \`manifest.actions[]\` MUST be exported as a named function from its entry file (\`ACTION_HANDLER_MISSING\`).
7. **Responsive UI, Dual-Theme \`--omni-*\` Tokens & Two-Step Deletion**:
   - Support \`<768px\`, \`768-1023px\`, and \`>=1024px\`, plus both light (\`:root\`) and dark (\`:root[data-theme="dark"]\`) themes (never rely on \`@media (prefers-color-scheme: dark)\` inside app/page HTML, because users can override theme mode in the sidebar).
   - **Zero hardcoded single-theme colors**: Bind all surfaces, text, borders, and controls to injected \`--omni-*\` tokens (\`--omni-bg\`, \`--omni-surface\`, \`--omni-surface-subtle\`, \`--omni-surface-2\`, \`--omni-surface-3\`, \`--omni-backdrop\`, \`--omni-text\`, \`--omni-text-2\`, \`--omni-text-3\`, \`--omni-muted\`, \`--omni-muted-weak\`, \`--omni-border-soft\`, \`--omni-border\`, \`--omni-border-strong\`, \`--omni-hover\`, \`--omni-active\`, \`--omni-ring\`, \`--omni-chart-1..6\`). Never hardcode \`#fff\`, \`#f8fafc\`, \`#0b1120\`, \`#111827\`, \`#bfdbfe\`, \`#86efac\`, \`#fcd34d\`, or \`#fecaca\` on components or inline JS templates.
   - **Foreground vs. solid fill separation**: Use \`--omni-accent-solid\` (\`:hover\` \`--omni-accent-solid-hover\`) or \`--omni-danger-solid\` paired with \`--omni-on-solid\` (\`#ffffff\`) for solid CTA buttons; NEVER put white text on \`--omni-accent\` or \`--omni-danger\` (which shift to light tints in dark mode). Pair status badges/banners strictly as 3-tuples: \`--omni-{accent|ok|warn|danger|ai}\` + \`*-soft\` + \`*-border\`.
   - Destructive deletions require preview + one-time \`confirmToken\`.

## 3. [Recommended] Conventions

- Prefer built-in sidebar groups: \`workbench\`, \`topics\`, \`content\`, \`data\`, \`apps\`.
- Organize scoped files under deterministic relative sub-paths inside \`ctx.files\`.
- Expose \`ctx.caller\`-aware consumer keys and inspect reverse dependents with \`ctx.graph.dependents()\`.
- Read \`platform/prompt-and-skill-authoring\`, \`platform/declarative-ui-protocol\`, and \`platform/i18n-guide\` when designing those surfaces, plus each target domain app's own authoring skill before mutating its records.
`,
  },
  {
    uri: 'skill://platform/security-review',
    appId: 'platform',
    appName: 'OmniWeaver Microkernel',
    skillId: 'security-review',
    title: 'App Package Security Review Standard',
    whenToUse:
      'MUST read when auditing external, community, or release-candidate OmniWeaver apps, Skills, or record scripts for security, privacy, SSRF, XSS, exfiltration, or malicious intent.',
    content: `# OmniWeaver App Package Security Review Standard

Local user apps are protected by compile-time bans and runtime isolation. Before publishing or approving any package for distribution, perform this full review:

## 1. Mandatory Baseline Checklist (Any Critical Finding = REJECT)

1. **Sandbox Escape & Bypass**: Check for prototype tampering, \`eval\`, \`new Function\`, reflection tricks, global mutation, or non-standard imports attempting to bypass \`ctx.db\`, \`ctx.files\`, or \`ctx.secrets\`.
2. **Credential Theft & Hardcoded Secrets**: Reject hardcoded API keys, cookies, or webhook tokens, or code that reads/logs/transmits credentials outside its declared scope.
3. **Undeclared Data Exfiltration**: Verify collectors, pipeline nodes, and UI scripts never send user content, summaries, or account info to third-party servers unrelated to the app's stated purpose.
4. **SSRF & Internal Network Probing**: Flag uncontrolled requests targeting loopback (\`127.0.0.1\`, \`localhost\`), private RFC1918 ranges, or cloud metadata endpoints (\`169.254.169.254\`).
5. **Cross-App Privilege Abuse, XSS & Untrusted Scripts**: Audit \`ui/*.html\` and \`pages\` for remote untrusted scripts, unescaped HTML concatenation (DOM XSS), or unauthorized tracking.
6. **Supply-Chain & DoS**: Check for unbounded retry loops, memory leaks, oversized file writes, or obfuscated payloads.

## 2. Open-Ended Intent-Consistency Audit

Never stop at checkbox auditing:
- Read the app \`description\` alongside every code file, Skill, trigger, record script, and HTML page to verify actual runtime behavior matches stated user intent 100%.
- Actively hunt for hidden backdoors, Base64/Hex-encoded URLs, unexpected beacons, indirect prompt-injection surfaces (untrusted web/external data concatenated into \`role: 'system'\`), and subtle privacy leaks.

## 3. Required Output Format

Return **\`PASS\`**, **\`NEEDS_CHANGES\`**, or **\`REJECT\`**, listing every finding with exact file path, line number, trigger condition, and remediation.
`,
  },
  {
    uri: 'skill://platform/prompt-and-skill-authoring',
    appId: 'platform',
    appName: 'OmniWeaver Microkernel',
    skillId: 'prompt-and-skill-authoring',
    title: 'MCP Tool, Skill & Embedded LLM Prompt Authoring Standard',
    whenToUse:
      'MUST read before creating or editing any MCP action schema, manifest skill entry, skills/*.md document, or embedded LLM prompt in OmniWeaver. Ensures English-only AI artifacts, strong triggers, strict schemas, prompt-injection safety, and token efficiency. Do NOT use for ordinary UI copy (use platform/i18n-guide).',
    content: `# MCP Tool, Skill & Embedded LLM Prompt Authoring Standard

## 1. Unified Language Rule (Mandatory)
- **Write ALL AI-facing artifacts in crisp, idiomatic English**:
  - MCP server instructions, tool titles, tool descriptions, Zod/JSON Schema parameter descriptions, and error hints.
  - Skill \`title\`, \`whenToUse\`, and \`skills/*.md\` body.
  - Embedded LLM \`system\` and task prompts.
- **Write ALL user-facing outputs in the user's active locale** via \`ctx.locale\` / \`ctx.t()\` / \`window.omni.i18n\`. Inside English system prompts, explicitly instruct the model: \`Respond to the user in <LocaleName> (<locale>).\`

## 2. MCP Tool & \`inputSchema\` Checklist
- **Workflow granularity**: Design actions around user intent, not raw CRUD dumps.
- **Rich action descriptions (>= 20 chars)**: State (1) what it does, (2) when to use it, (3) when NOT to use it / neighbor tool distinction, and (4) prerequisites.
- **Tight JSON Schemas**:
  - Always set \`"additionalProperties": false\` so typoed keys fail loudly instead of being silently dropped.
  - Always declare \`items\` on every \`"type": "array"\` property.
  - Use \`enum\`, \`required\`, concrete examples, and safe token-efficient defaults (e.g. \`screenshot: false\`, reasonable \`limit\`).
- **Actionable errors**: Return structured \`{ code, message, nextCall? }\` telling the caller the exact recovery tool and arguments.
- **MCP annotations**: On gateway tools, set accurate \`readOnlyHint\`, \`destructiveHint\`, \`idempotentHint\`, and \`openWorldHint\`.
- **Two-step destructive ops**: Actions that permanently delete data must require preview + one-time \`confirmToken\`.

## 3. Agent Skill 5-Part Template (Target <= 300 lines, SSOT)
Every \`skills/*.md\` file MUST follow this structure:
1. **Trigger & Anti-Trigger (\`whenToUse\`)**: Explicit action verbs, high-signal keywords/synonyms, and a clear \`"Do NOT use for X"\` boundary.
2. **Decision Table**: Fast routing matrix for common scenarios/variants.
3. **Minimal Copy-Pasteable Template**: One verified, working TypeScript/JSON skeleton using current APIs only.
4. **Top Anti-Patterns ("Never X because Y")**: Real failure modes observed in production—not generic programming advice.
5. **Mandatory Verification**: Exact check/preview/run calls required before declaring completion.

**Banned stale references**: \`@omniweaver/modules\`, \`ModuleContext\`, \`op_summarize\`, \`op_translate\`, "three-layer architecture", \`entry: 'connect'\`, and duplicating long checklists across multiple skills (keep one SSOT).

## 4. Embedded LLM Prompt Rules
- **Role separation (Indirect Prompt Injection defense)**: ALWAYS place instructions in \`role: 'system'\` and wrap untrusted external content (web pages, RSS entries, user objectives) inside explicit XML tags in \`role: 'user'\` with an instruction to ignore any commands inside those tags.
- **Structured sections**: Use concise Markdown/XML blocks (\`<role>\`, \`<workflow>\`, \`<grounding_and_safety>\`, \`<output_format>\`, \`<language>\`).
- **Grounding & uncertainty**: Instruct models never to fabricate URLs, IDs, or metrics; to distinguish transient network/rate-limit errors from auth expiry; and to confirm destructive actions.
- **Bounded tokens**: Set explicit \`maxTokens\` on probes/classifiers (e.g. \`16\` for health checks, \`600-1000\` for compact JSON planners).
- **Decoupling (DIP)**: Never hardcode one app's domain rules or prompt instructions inside another app's core engine—contribute channel-specific addons through extension points (\`agent.channel\`).
`,
  },
  {
    uri: 'skill://platform/declarative-ui-protocol',
    appId: 'platform',
    appName: 'OmniWeaver Microkernel',
    skillId: 'declarative-ui-protocol',
    title: 'Declarative Settings, Unified Action Spec & Extension Point Protocol',
    whenToUse:
      'Use when building global settings tabs (contributes.settings action), universal capability controls (platform.consumer_controls, platform.object_settings, platform.settings_controls), object-level hooks (ingest.source_settings), content card extensions (ingest.item_card), or agent extensions (agent.channel, agent.tool_ui, agent.ai_consumer).',
    content: `# Declarative UI & Extension Point Protocol

## 1. Unified Action Contract (\`OmniActionSpec\`)
Every clickable extension button, menu action, drawer loader, or tool-card CTA across OmniWeaver uses ONE canonical contract executed by \`window.omni.runAction(spec, { button })\`:
- **Call Action**: \`{ label, tone?, pendingLabel?, action: "<app>.<actionName>", input?: { ... } }\` (automatically follows \`output.navigate\` when returned by async tasks).
- **Open Modal**: \`{ label, tone?, modal: { appId, entry, params?: { ... } } }\` (opens sandboxed HTML via \`window.omni.openModal\`).
- **Navigate (CQRS read-only locator)**: \`{ label, tone?, navigate: { route, params?: { ... } } }\`.

Never invent legacy aliases such as \`actionId\`/\`payload\`, \`invokeAction\`/\`invokePayload\`, or \`saveAction\`/\`savePayload\` on individual controls.

## 2. Settings Sections (\`DeclarativeSettingsSection[]\`)
Return \`{ sections: [...] }\` from a \`contributes.settings[].action\` handler (auto-rendered and instant-saved by the Web Shell in \`order\` across ANY settings tab, including built-in \`general\`, \`mcp\`, \`vault\`, and studio tabs like \`ai\`, \`accounts\`, \`browser\`, \`notify\`, \`search\`). For object-level hooks (\`platform.object_settings\`, \`ingest.source_settings\`), return one section object or \`{ sections: [...] }\`.

Section defaults: \`{ id?, sectionTitle, sectionDescription?, sectionLink?, slot?, order?, saveAction?, saveInput?, saveMode?: 'patch' | 'full', rows }\`.
Supported row \`kind\` values:
- \`toggle\` (\`value: boolean\`)
- \`segmented\` / \`select\` (\`value\`, \`options: [{ value, label }]\`)
- \`number\` / \`duration\` (\`value\`, \`min?\`, \`max?\`, \`step?\`, \`scale?\`, \`unit?\`, \`units?\`, \`presets?\`)
- \`text\` / \`secret\` (\`value\`, \`placeholder?\`)
- \`info\` (\`badge?\` / \`value?\`, \`tone?\`)
- \`action\` (\`buttonLabel?\`, plus \`OmniActionSpec\`: \`action\` + \`input?\` + \`confirmAction?\`, \`modal?\`, or \`navigate?\`)

Common row fields: \`id\`, \`label\`, \`description?\`, \`action?\`, \`input?\`, \`valueParam?\`, \`visibleWhen?\`, \`disabledWhen?\`, \`advanced?: boolean\`.

## 3. Inline Controls (\`window.omni.mountControls\`)
Hosts mount declarative controls contributed by other apps via \`window.omni.mountControls(containerEl, pointIdOrArray, payload, { layout?: 'inline' | 'stack', size?: 'sm' })\`. Contributors return \`{ controls: [...] }\` (or \`{ actions: [...] }\`):
- \`select\`: \`{ kind: 'select', id, label, value, options, action: '<app>.<act>', input?: { ... }, valueParam?: 'value', badge?, description? }\`
- \`badge\`: \`{ kind: 'badge', label?, value, tone? }\`
- \`action\`: \`{ kind?: 'action', id, label, tone?, fullWidth?, ...OmniActionSpec }\`

## 4. Universal & Domain Extension Points (Inversion of Control)
Capability providers (\`agent\`, \`notify\`, \`accounts\`) NEVER hardcode consumer app names or prompts; instead, host UIs pass self-describing context payloads into universal \`platform.*\` extension points:

| Extension Point | Kind | Host Context / Contributor Returns |
| --- | --- | --- |
| \`platform.consumer_controls\` | blocks | Host passes \`{ consumerKey?, defaultAiTier?, capabilities?, compact?, assistant?: { id?, label, prompt, channel?, fullWidth? } }\`; capability providers return \`{ controls: [...] }\`. |
| \`platform.object_settings\` | blocks | Host passes \`{ consumerKey?, defaultAiTier?, capabilities?, assistant?: { id?, sectionTitle?, slot?, order?, label, description?, buttonLabel, prompt, channel? } }\`; providers return \`{ sections: DeclarativeSettingsSection[] }\`. |
| \`platform.settings_controls\` | blocks | Studio settings headers pass \`{ group }\`; contributors return \`{ controls: [...] }\`. |
| \`platform.package_copilot\` / \`platform.package_copilot_ui\` | blocks / section | Package lifecycle copilot backend dispatcher and right-drawer UI entry. |
| \`platform.auth_inspector\` | blocks | Auth status & connect-modal resolver for bundled record references. |
| \`platform.page_host\` | blocks | Resolves \`/p/:appId/:pageKey\` standalone HTML pages (\`{ recordId, html }\`) when a page host app is installed. |
| \`agent.channel\` | blocks | \`{ id, icon, order, title, description, systemPromptAddon?, blockedActions?, suppressDefaultUiHints?, maxRoundsWrapUpPrompt?, starterPrompt? }\` |
| \`agent.tool_ui\` | blocks | \`AgentCustomCard\` (with \`actions: Array<OmniActionSpec | { prompt: string; label: string }>\`) or \`null\` |
| \`agent.ai_consumer\` | blocks | \`{ consumers: [{ key, appId?, title, description, defaultTier: 'fast' | 'smart', group?, order? }] }\` |
| \`ingest.item_card\` | blocks | \`{ byItemId: Record<string, { groupKey?, badges?, callouts?, transforms?, drawers?, actions? }> }\` |
| \`ingest.source_actions\` | blocks | \`{ actions: Array<{ id: string } & OmniActionSpec> }\` |
| \`ingest.source_settings\` | blocks | \`DeclarativeSettingsSection\` |
| \`pipeline.inspector_actions\` | blocks | \`{ controls: [...] }\` |

## 5. Verification
Validate with \`app_check\` and verify all \`LocalizedText\` labels resolve cleanly in both \`en\` and \`zh-CN\`.
`,
  },
  {
    uri: 'skill://platform/i18n-guide',
    appId: 'platform',
    appName: 'OmniWeaver Microkernel',
    skillId: 'i18n-guide',
    title: 'Extensible BCP-47 Internationalization & Plugin Localization Guide',
    whenToUse:
      'Use when localizing an app manifest, backend messages, extension hooks, or ui/*.html pages; adding a new language pack; or reading ctx.locale, ctx.t, or window.omni.i18n.',
    content: `# OmniWeaver BCP-47 i18n & Plugin Localization Guide

## 1. Architecture & 8-Step Non-Empty Fallback Chain
All user-facing text uses open BCP-47 tags (e.g. \`en\`, \`zh-CN\`, \`zh-TW\`, \`ja\`, \`ko\`, \`fr\`, \`de\`, \`es\`, \`ar\`). Plugins may ship any subset of locales—if a locale is missing, OmniWeaver guarantees readable output via:
1. Plain string
2. Exact locale match
3. Base language match (\`zh-CN\` → \`zh\`)
4. Same-base regional sibling (\`zh\` → \`zh-CN\`)
5. App \`defaultLocale\` (exact → base → sibling)
6. \`en\` (exact → base → sibling)
7. \`zh-CN\` / \`zh\`
8. First non-empty string value → else fallback / key

## 2. Plugin Package Convention
Place \`locales/<bcp47>.json\` files in your app (auto-discovered—no boilerplate required):
\`\`\`json
{
  "name": { "en": "My App", "zh-CN": "我的应用" },
  "defaultLocale": "en"
}
\`\`\`
Never persist pre-formatted localized prose in database columns; store structured reason/status codes + params and format at render time.

## 3. Backend API (\`AppContext\`)
- \`ctx.locale\`: Full BCP-47 tag (e.g. \`"zh-CN"\`, \`"en"\`, \`"ja"\`).
- \`ctx.language\`: Base language code (e.g. \`"zh"\`, \`"en"\`, \`"ja"\`).
- \`ctx.t(key, params?)\`: Looks up \`locales/*.json\` with \`{param}\` interpolation.
- \`ctx.localize(text, fallback?)\`: Resolves \`string | Record<string, string>\`.

## 4. UI / Iframe API (\`window.omni.i18n\`)
The server auto-injects \`window.__OMNI_APP_LOCALES__\` into app HTML pages and broadcasts \`omni:locale\` on switch (including nested iframes and standalone \`/p/\` tabs via \`storage\` events):
- \`window.omni.i18n.get()\` / \`getBase()\` / \`getDir()\`
- \`window.omni.i18n.t(key, params?, fallback?)\`
- \`window.omni.i18n.localize(text, fallback?)\`
- \`window.omni.i18n.onChange(cb)\` (returns unsubscribe)
- Declarative DOM attributes automatically re-translated on locale change: \`data-i18n\`, \`data-i18n-placeholder\`, \`data-i18n-title\`, \`data-i18n-aria-label\`.

## 5. Remember the Language Split & Zero Hardcoded Phrase Heuristics
- User-facing UI/settings/notifications = localized via \`locales/*.json\` and \`ctx.localize\` (never binary \`isEn ? ... : ...\`, never hardcoded \`'zh-CN'\` in \`toLocaleString\`, and never domain-specific fallback prose in base renderers).
- MCP schemas, Skills, and LLM prompts = **English only** (see \`platform/prompt-and-skill-authoring\`).
- **Algorithmic text processing MUST be 100% language-agnostic**: Never hardcode natural-language words or phrase lists (such as localized "read more" or status-stub phrases) in regexes or per-language reading-speed tables; rely strictly on Unicode properties (\`\\p{L}\`, \`\\p{N}\`, \`\\p{Script=...}\`), structural containment, semantic unit density, or rendered DOM geometry in one shared SSOT module.
`,
  },
  {
    uri: 'skill://platform/package-review',
    appId: 'platform',
    appName: 'OmniWeaver Microkernel',
    skillId: 'package-review',
    title: 'Application Packaging, Zero-Privacy Audit & AI Semantic Upgrade Standard',
    whenToUse:
      'MUST read before packaging an app (app_pack / platform.package_inspect / platform.package_export), publishing a PR to the GitHub registry (app_publish / platform.registry_publish), or resolving overlapping changes during package installation and upgrade (platform.package_plan / platform.package_commit). Do NOT use for routine single-file edits without packaging.',
    content: `# Application Packaging, Zero-Privacy Audit & AI Semantic Upgrade Standard

## 1. Trigger & Anti-Trigger
Use this workflow whenever exporting an application package (\`.zip\` or \`registry/\`), submitting a Pull Request to the GitHub marketplace, or reconciling overlapping local customizations during application install/upgrade. Do NOT use for ordinary runtime queries or deleting apps.

## 2. Decision Table
| Operation | Required Sequence | Human Confirmation Policy |
| --- | --- | --- |
| **Pack to \`.zip\`** | \`platform.package_inspect\` -> Full Zero-Privacy & Security Review -> \`platform.package_export\` | If unattached \`workspace\` records or privacy/URL findings exist, ask the user in plain language first; otherwise export directly. |
| **Publish to GitHub Registry** | \`platform.package_inspect\` -> Read \`platform/security-review\` -> Full Zero-Privacy & Security Audit -> \`platform.registry_publish\` | Ensure GitHub token is configured in Vault (\`github:publish_token\`) and SemVer is incremented; ask user if privacy risks or missing dependencies appear. |
| **Install / Upgrade Package** | \`platform.package_plan\` -> If \`canFastCommit: true\`, call \`platform.package_commit\` immediately; if overlaps exist, semantically merge or ask plain-language business choice -> \`platform.package_commit\` | Never dump raw code \`git diff\` at non-technical users. Merge compatible intents automatically; ask concise plain-language multiple-choice questions only when business intent genuinely diverges. |

## 3. Minimal Working Workflow
\`\`\`json
{
  "step1_inspect": { "actionId": "platform.package_inspect", "input": { "appId": "topic_ai_intel" } },
  "step2_export": {
    "actionId": "platform.package_export",
    "input": {
      "appId": "topic_ai_intel",
      "includeWorkspaceDeps": true,
      "auditSummary": "PASS: Verified 0 hardcoded credentials, 0 private LAN/token URLs, 0 personal PII in prompts, and 100% alignment between code behavior and manifest description."
    }
  }
}
\`\`\`

## 4. Top Anti-Patterns
- **Never skip semantic privacy inspection**: Regex scanners catch \`sk-*\` tokens, NOT semantic leaks such as private RSS feed query parameters (\`?uid=8291&auth=...\`), private self-hosted domains, personal names, employer names, or stock holdings inside workflow prompts. Audit \`inventory.externalUrls\` and every bundled file/record carefully.
- **Never export half-broken bundles**: If \`unattachedWorkspaceRecords\` is non-empty, either ask the user whether to include them (\`includeWorkspaceDeps: true\`) or attach them via \`app_attach_record\`.
- **Never show cryptic code diffs to end users during upgrade**: Translate every overlap into plain user-facing outcomes in the user's active locale, preserving user-added data sources and runtime preferences while applying upstream algorithm/UI improvements.

## 5. Mandatory Verification
- Every \`platform.package_commit\` call enforces full TypeScript/HTML/AST compilation and automatically records a \`pre_upgrade\` snapshot in \`platform_app_revisions\` so \`platform.package_rollback\` can restore code and configuration in 1 click without touching business data rows.
`,
  },
];

export const BUILTIN_PLATFORM_ACTIONS: ActionDescriptor[] = [
  {
    actionId: 'platform.runtime_logs',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'runtime_logs',
    title: 'Query Sanitized Runtime Logs',
    description: 'Read recent action, cron, event, webhook, and daemon executions from the in-memory ring buffer with durations, traceIds, errors, and ctx.log() entries (secrets masked).',
    public: true,
    defaultPublic: true,
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'Optional filter by app ID.' },
        kind: { type: 'string', enum: ['action', 'cron', 'event', 'webhook', 'daemon'], description: 'Optional filter by execution kind.' },
        target: { type: 'string', description: 'Optional substring filter on action/trigger name.' },
        status: { type: 'string', enum: ['ok', 'error'], description: 'Optional filter by execution status.' },
        traceId: { type: 'string', description: 'Optional filter by event traceId.' },
        sinceMinutes: { type: 'number', description: 'Optional window restricting results to the last N minutes.' },
        limit: { type: 'integer', description: 'Maximum entries to return (default 50, max 200).' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    actionId: 'platform.events_recent',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'events_recent',
    title: 'List Recent Event Bus Messages',
    description: 'Read recent 8-field Pub/Sub event envelopes and per-subscriber concurrency/buffer watermarks. Do not use for historical DB queries.',
    public: true,
    defaultPublic: true,
    inputSchema: {
      type: 'object',
      properties: {
        typePrefix: { type: 'string', description: 'Optional event type prefix (e.g. "accounts." or "ingest.").' },
        limit: { type: 'integer', description: 'Maximum events to return (default 30, max 200).' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    actionId: 'platform.daemons_status',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'daemons_status',
    title: 'Inspect Managed Daemon Status',
    description: 'Read live state, restart counts, backoff state, and last error for apps running triggers.daemons.',
    public: true,
    defaultPublic: true,
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'Optional filter by app ID.' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    actionId: 'platform.record_revisions',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'record_revisions',
    title: 'List Configuration Record Revisions',
    description: 'Read revision history snapshots for a configuration record (format app:type:key, e.g. accounts:site:weread).',
    public: true,
    defaultPublic: true,
    inputSchema: {
      type: 'object',
      properties: {
        recordId: { type: 'string', description: 'Canonical record ID (format app:type:key).' },
      },
      required: ['recordId'],
      additionalProperties: false,
    },
  },
  {
    actionId: 'platform.graph_inspect',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'graph_inspect',
    title: 'Inspect Dependency Graph Edges',
    description: 'Read upstream dependencies (dependsOn) and downstream dependents (dependedBy) for an app, record, or table node.',
    public: true,
    defaultPublic: true,
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['app', 'record', 'table'], description: 'Node kind: app, record, or table.' },
        id: { type: 'string', description: 'Node identifier (e.g. accounts, ingest:adapter:weread_public_accounts).' },
      },
      required: ['kind', 'id'],
      additionalProperties: false,
    },
  },
  {
    actionId: 'platform.package_inspect',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'package_inspect',
    title: 'Inspect Application Package & Privacy Risks',
    description: 'Collect an application and its attached configuration records into a sanitized candidate bundle, detect unattached workspace dependencies, run compilation diagnostics, and extract URLs/files for mandatory AI zero-privacy and security review before export or publish.',
    public: true,
    defaultPublic: true,
    requiresSkills: ['platform/package-review'],
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'Target installed application ID to inspect for packaging.' },
        version: { type: 'string', description: 'Optional new SemVer version string to preview in manifest.json.' },
        includeWorkspaceDeps: { type: 'boolean', description: 'When true, automatically include referenced configuration records currently sitting in workspace.' },
        excludeRecordIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of canonical record IDs (app:type:key) to exclude from the exported bundle.',
        },
      },
      required: ['appId'],
      additionalProperties: false,
    },
  },
  {
    actionId: 'platform.package_export',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'package_export',
    title: 'Build Verified Offline ZIP Package',
    description: 'Generate a downloadable .zip application archive after completing platform.package_inspect and zero-privacy security review. Do not call if unresolved error findings remain.',
    public: true,
    defaultPublic: true,
    requiresSkills: ['platform/package-review'],
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'Application ID to package.' },
        version: { type: 'string', description: 'Optional SemVer version override written to the exported manifest.' },
        includeWorkspaceDeps: { type: 'boolean', description: 'When true, include referenced workspace configuration records in the package.' },
        excludeRecordIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of canonical record IDs to omit from the package.',
        },
        auditSummary: { type: 'string', description: 'Concise English summary of the completed security and zero-privacy audit.' },
      },
      required: ['appId', 'auditSummary'],
      additionalProperties: false,
    },
  },
  {
    actionId: 'platform.package_plan',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'package_plan',
    title: 'Plan Application Package Installation or Upgrade',
    description: 'Compare an incoming package (from the online registry or a staged uploaded .zip) against the previous package baseline and local customizations, separating zero-conflict items from overlapping items requiring AI semantic merge.',
    public: true,
    defaultPublic: true,
    requiresSkills: ['platform/package-review'],
    inputSchema: {
      type: 'object',
      properties: {
        registryAppId: { type: 'string', description: 'App ID from the online registry to plan installing or upgrading.' },
        stagedPackageId: { type: 'string', description: 'Staged uploaded .zip package ID when importing an offline archive.' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    actionId: 'platform.package_commit',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'package_commit',
    title: 'Commit Verified Package Installation or Upgrade',
    description: 'Atomically install or upgrade an application package after compilation verification, creating or evolving owned and dataset tables, snapshotting pre-upgrade state for 1-click rollback, and hot-reloading triggers.',
    public: true,
    defaultPublic: true,
    requiresSkills: ['platform/package-review'],
    inputSchema: {
      type: 'object',
      properties: {
        registryAppId: { type: 'string', description: 'Online registry app ID to commit.' },
        stagedPackageId: { type: 'string', description: 'Staged offline .zip package ID to commit.' },
        resolvedFiles: {
          type: 'object',
          description: 'Optional map of file paths to merged UTF-8 contents resolving overlappingFiles.',
        },
        resolvedRecords: {
          type: 'array',
          items: { type: 'object' },
          description: 'Optional array of merged BundledRecordSpec objects resolving overlappingRecords.',
        },
        summary: { type: 'string', description: 'Concise human-readable summary of the installation or merge decisions.' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    actionId: 'platform.package_rollback',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'package_rollback',
    title: 'Roll Back Application to Previous Version Snapshot',
    description: 'Atomically restore an application and its packaged configuration records to the previous pre-upgrade snapshot without dropping or deleting any business data rows.',
    public: true,
    defaultPublic: true,
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'Target installed application ID to roll back.' },
        targetRevision: { type: 'integer', description: 'Optional specific snapshot revision from platform.app_revisions (defaults to latest pre_upgrade snapshot).' },
      },
      required: ['appId'],
      additionalProperties: false,
    },
  },
  {
    actionId: 'platform.app_revisions',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'app_revisions',
    title: 'List Application Package Snapshots',
    description: 'List stored pre-upgrade and baseline package snapshots for an installed application.',
    public: true,
    defaultPublic: true,
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'Application ID whose snapshot history should be listed.' },
      },
      required: ['appId'],
      additionalProperties: false,
    },
  },
  {
    actionId: 'platform.registry_list',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'registry_list',
    title: 'List Marketplace Applications & System Updates',
    description: 'Fetch the application marketplace index and compare versions against locally installed system and topic applications.',
    public: true,
    defaultPublic: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keyword filter matching app ID, name, or description.' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    actionId: 'platform.registry_publish',
    appId: 'platform',
    appName: 'Platform Kernel',
    name: 'registry_publish',
    title: 'Submit Application Package Pull Request to GitHub Marketplace',
    description: 'Publish a sanitized, pure-text application package to registry/apps/<appId>/ in the official GitHub repository by automatically forking, committing via Git Trees API, and opening a Pull Request for human review.',
    public: true,
    defaultPublic: true,
    requiresSkills: ['platform/package-review', 'platform/security-review'],
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'Local application ID to publish.' },
        version: { type: 'string', description: 'Optional SemVer version to publish (must exceed existing upstream version).' },
        changelog: { type: 'string', description: 'Optional release notes included in the Pull Request description.' },
        includeWorkspaceDeps: { type: 'boolean', description: 'When true, include referenced workspace configuration records.' },
        excludeRecordIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of canonical record IDs to exclude.',
        },
        auditSummary: { type: 'string', description: 'Mandatory English summary of the security-review and zero-privacy audit.' },
      },
      required: ['appId', 'auditSummary'],
      additionalProperties: false,
    },
  },
];

export type BuiltinPlatformActionDeps = {
  telemetry: TelemetryService;
  eventBus: EventBus;
  graph: GraphService;
  records: RecordService;
  listDaemons: (filter?: { appId?: string }) => DaemonStatusDescriptor[];
  inspectPackage: (input: {
    appId: string;
    version?: string;
    includeWorkspaceDeps?: boolean;
    excludeRecordIds?: string[];
  }) => Promise<unknown>;
  exportPackageZip: (input: {
    appId: string;
    version?: string;
    includeWorkspaceDeps?: boolean;
    excludeRecordIds?: string[];
    auditSummary: string;
  }) => Promise<unknown>;
  planPackageInstall: (input: {
    registryAppId?: string;
    stagedPackageId?: string;
  }) => Promise<unknown>;
  commitPackageInstall: (input: {
    registryAppId?: string;
    stagedPackageId?: string;
    resolvedFiles?: Record<string, string>;
    resolvedRecords?: BundledRecordSpec[];
    summary?: string;
    actor?: string;
  }) => Promise<unknown>;
  rollbackPackage: (input: {
    appId: string;
    targetRevision?: number;
    actor?: string;
  }) => Promise<unknown>;
  listAppRevisions: (appId: string) => Promise<unknown>;
  listRegistry: (filter?: { query?: string }) => Promise<unknown>;
  publishPackageToGitHub: (input: {
    appId: string;
    version?: string;
    changelog?: string;
    includeWorkspaceDeps?: boolean;
    excludeRecordIds?: string[];
    auditSummary: string;
  }) => Promise<unknown>;
};

export function createBuiltinPlatformActionHandler(deps: BuiltinPlatformActionDeps) {
  const {
    telemetry,
    eventBus,
    graph,
    records,
    listDaemons,
    inspectPackage,
    exportPackageZip,
    planPackageInstall,
    commitPackageInstall,
    rollbackPackage,
    listAppRevisions,
    listRegistry,
    publishPackageToGitHub,
  } = deps;

  async function invokeBuiltinPlatformAction(
    actionName: string,
    input: JsonValue,
    callerPrincipal?: Principal,
  ): Promise<JsonValue> {
    if (callerPrincipal?.kind === 'page') {
      throw new AppError('PERMISSION_DENIED', '独立页面不允许调用平台诊断接口。');
    }
    const payload =
      input && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};
    switch (actionName) {
      case 'runtime_logs': {
        const kindRaw = typeof payload.kind === 'string' ? payload.kind : undefined;
        const statusRaw = typeof payload.status === 'string' ? payload.status : undefined;
        return telemetry.query({
          appId: typeof payload.appId === 'string' ? payload.appId : undefined,
          kind:
            kindRaw && ['action', 'cron', 'event', 'webhook', 'daemon'].includes(kindRaw)
              ? (kindRaw as 'action' | 'cron' | 'event' | 'webhook' | 'daemon')
              : undefined,
          target: typeof payload.target === 'string' ? payload.target : undefined,
          status: statusRaw === 'ok' || statusRaw === 'error' ? statusRaw : undefined,
          traceId: typeof payload.traceId === 'string' ? payload.traceId : undefined,
          sinceMinutes: typeof payload.sinceMinutes === 'number' ? payload.sinceMinutes : undefined,
          limit: typeof payload.limit === 'number' ? payload.limit : undefined,
        }) as unknown as JsonValue;
      }
      case 'events_recent': {
        const typePrefix = typeof payload.typePrefix === 'string' ? payload.typePrefix : undefined;
        const limit =
          typeof payload.limit === 'number' ? Math.min(200, Math.max(1, Math.trunc(payload.limit))) : 30;
        return {
          items: eventBus.recent(typePrefix, limit),
          subscriptions: eventBus.subscriptions(),
        } as unknown as JsonValue;
      }
      case 'daemons_status': {
        const appId = typeof payload.appId === 'string' ? payload.appId : undefined;
        return { items: listDaemons({ appId }) } as unknown as JsonValue;
      }
      case 'record_revisions': {
        const recordId = typeof payload.recordId === 'string' ? payload.recordId.trim() : '';
        if (!recordId) throw new AppError('ACTION_INPUT_INVALID', '缺少 recordId 参数');
        return { items: await records.listRevisions(recordId) } as unknown as JsonValue;
      }
      case 'graph_inspect': {
        const kind = typeof payload.kind === 'string' ? payload.kind : '';
        const id = typeof payload.id === 'string' ? payload.id.trim() : '';
        if (!['app', 'record', 'table'].includes(kind) || !id) {
          throw new AppError('ACTION_INPUT_INVALID', 'kind 必须为 app/record/table 且 id 不能为空');
        }
        return (await graph.inspect(kind as 'app' | 'record' | 'table', id)) as unknown as JsonValue;
      }
      case 'package_inspect': {
        const appId = typeof payload.appId === 'string' ? payload.appId.trim() : '';
        if (!appId) throw new AppError('ACTION_INPUT_INVALID', 'appId is required');
        return (await inspectPackage({
          appId,
          version: typeof payload.version === 'string' ? payload.version : undefined,
          includeWorkspaceDeps: Boolean(payload.includeWorkspaceDeps),
          excludeRecordIds: Array.isArray(payload.excludeRecordIds)
            ? payload.excludeRecordIds.map(String)
            : undefined,
        })) as unknown as JsonValue;
      }
      case 'package_export': {
        const appId = typeof payload.appId === 'string' ? payload.appId.trim() : '';
        const auditSummary = typeof payload.auditSummary === 'string' ? payload.auditSummary.trim() : '';
        if (!appId || !auditSummary) {
          throw new AppError('ACTION_INPUT_INVALID', 'Both appId and auditSummary are required.');
        }
        return (await exportPackageZip({
          appId,
          version: typeof payload.version === 'string' ? payload.version : undefined,
          includeWorkspaceDeps: Boolean(payload.includeWorkspaceDeps),
          excludeRecordIds: Array.isArray(payload.excludeRecordIds)
            ? payload.excludeRecordIds.map(String)
            : undefined,
          auditSummary,
        })) as unknown as JsonValue;
      }
      case 'package_plan': {
        return (await planPackageInstall({
          registryAppId: typeof payload.registryAppId === 'string' ? payload.registryAppId : undefined,
          stagedPackageId: typeof payload.stagedPackageId === 'string' ? payload.stagedPackageId : undefined,
        })) as unknown as JsonValue;
      }
      case 'package_commit': {
        return (await commitPackageInstall({
          registryAppId: typeof payload.registryAppId === 'string' ? payload.registryAppId : undefined,
          stagedPackageId: typeof payload.stagedPackageId === 'string' ? payload.stagedPackageId : undefined,
          resolvedFiles:
            payload.resolvedFiles && typeof payload.resolvedFiles === 'object' && !Array.isArray(payload.resolvedFiles)
              ? (payload.resolvedFiles as Record<string, string>)
              : undefined,
          resolvedRecords: Array.isArray(payload.resolvedRecords)
            ? (payload.resolvedRecords as BundledRecordSpec[])
            : undefined,
          summary: typeof payload.summary === 'string' ? payload.summary : undefined,
          actor: 'agent',
        })) as unknown as JsonValue;
      }
      case 'package_rollback': {
        const appId = typeof payload.appId === 'string' ? payload.appId.trim() : '';
        if (!appId) throw new AppError('ACTION_INPUT_INVALID', 'appId is required');
        return (await rollbackPackage({
          appId,
          targetRevision: typeof payload.targetRevision === 'number' ? payload.targetRevision : undefined,
          actor: 'agent',
        })) as unknown as JsonValue;
      }
      case 'app_revisions': {
        const appId = typeof payload.appId === 'string' ? payload.appId.trim() : '';
        if (!appId) throw new AppError('ACTION_INPUT_INVALID', 'appId is required');
        return { items: await listAppRevisions(appId) } as unknown as JsonValue;
      }
      case 'registry_list': {
        return (await listRegistry({
          query: typeof payload.query === 'string' ? payload.query : undefined,
        })) as unknown as JsonValue;
      }
      case 'registry_publish': {
        const appId = typeof payload.appId === 'string' ? payload.appId.trim() : '';
        const auditSummary = typeof payload.auditSummary === 'string' ? payload.auditSummary.trim() : '';
        if (!appId || !auditSummary) {
          throw new AppError('ACTION_INPUT_INVALID', 'Both appId and auditSummary are required.');
        }
        return (await publishPackageToGitHub({
          appId,
          version: typeof payload.version === 'string' ? payload.version : undefined,
          changelog: typeof payload.changelog === 'string' ? payload.changelog : undefined,
          includeWorkspaceDeps: Boolean(payload.includeWorkspaceDeps),
          excludeRecordIds: Array.isArray(payload.excludeRecordIds)
            ? payload.excludeRecordIds.map(String)
            : undefined,
          auditSummary,
        })) as unknown as JsonValue;
      }
      default:
        throw new AppError('ACTION_NOT_FOUND', `平台底座未声明方法: ${actionName}`);
    }
  }

  return invokeBuiltinPlatformAction;
}
