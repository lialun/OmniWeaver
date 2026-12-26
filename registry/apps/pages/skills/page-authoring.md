# Standalone Public Pages & Dual-Theme Authoring Guide

## 1. Trigger & Anti-Trigger
Use this guide before creating, updating, toggling, or deleting HTML5 pages managed by `pages` (served both in the Web Shell sidebar and standalone at `/p/<appId>/<pageId>`).
- **Do NOT** use for app-internal settings panels or modals (`ui/*.html`) that belong directly inside an app package `manifest.json`.
- **Do NOT** lock pages to a hardcoded dark-only or light-only palette.

## 2. Decision Table
| Scenario | Action / Rule |
| --- | --- |
| List or inspect existing pages | `pages.list` / `pages.get({ appId, pageId })` |
| Create or update a responsive dual-theme page | `pages.save` (supports open BCP-47 `groupLabel` maps) |
| Show/hide or permanently remove a page | `pages.toggle` / `pages.delete_page` (with user confirmation) |
| Load app-archived media inside `/p/` | Reference `/files/apps/<appId>/<relPath>` directly |
| Customize a topic accent (e.g., teal/amber) | Pair custom `--topic-*` variables in `:root` AND `:root[data-theme="dark"]` |

## 3. Minimal Copy-Pasteable Dual-Theme Template
The platform automatically injects `--omni-*` tokens and syncs `data-theme="light|dark"` in both the Web Shell and standalone `/p/` tabs:
```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  /* Optional: custom topic accent paired for BOTH light and dark themes */
  :root {
    --topic-accent: var(--omni-chart-2);
    --topic-accent-solid: #0d9488;
    --topic-accent-soft: rgba(13, 148, 136, 0.10);
    --topic-accent-border: rgba(13, 148, 136, 0.28);
    --topic-glow: rgba(13, 148, 136, 0.06);
  }
  :root[data-theme="dark"] {
    --topic-accent: var(--omni-chart-2);
    --topic-accent-solid: #0d9488;
    --topic-accent-soft: rgba(45, 212, 191, 0.15);
    --topic-accent-border: rgba(45, 212, 191, 0.34);
    --topic-glow: rgba(45, 212, 191, 0.10);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    min-height: 100dvh;
    background: radial-gradient(circle at 15% 0%, var(--topic-glow), transparent 38%), var(--omni-bg);
    color: var(--omni-text);
    font-family: var(--omni-font);
    -webkit-font-smoothing: antialiased;
  }
  .card {
    background: var(--omni-surface);
    border: 1px solid var(--omni-border);
    border-radius: var(--omni-radius);
    box-shadow: var(--omni-shadow-sm);
  }
  .btn {
    background: var(--omni-surface);
    color: var(--omni-text);
    border: 1px solid var(--omni-border);
  }
  .btn:hover { background: var(--omni-surface-2); }
  .btn-primary {
    background: var(--omni-accent-solid);
    border-color: var(--omni-accent-solid);
    color: var(--omni-on-solid);
  }
  .btn-primary:hover { background: var(--omni-accent-solid-hover); }
</style>
</head>
<body>
  <main class="card"></main>
  <script type="module">
    import { query } from "@omniweaver/apps/datasets";
  </script>
</body>
</html>
```

## 4. Top Anti-Patterns
- **Never lock `:root` to hardcoded dark or light neutrals** (e.g., `--bg: #0b1120` or `background: #fff`): in Light Mode the Web Shell sidebar is `#f1f5f9`, so a dark-locked page creates a jarring visual clash. Always bind base surfaces/text/borders to `var(--omni-*)`.
- **Never put white text (`#fff`) on `var(--omni-accent)` or `var(--omni-danger)`**: in Dark Mode those shift to light pastel foregrounds (`#60a5fa` / `#f87171`, failing WCAG contrast at `2.5:1`). Always use `var(--omni-accent-solid)` or `var(--omni-danger-solid)` with `var(--omni-on-solid)`.
- **Never hardcode pastel borders** (`#bfdbfe`, `#86efac`, `#fcd34d`, `#fecaca`): use `var(--omni-accent-border)`, `var(--omni-ok-border)`, `var(--omni-warn-border)`, `var(--omni-danger-border)`, or `var(--omni-ai-border)`.
- **Never use `@media (prefers-color-scheme: dark)`**: always match `:root[data-theme="dark"]` so manual theme switching in the sidebar works immediately.
- **Never embed API tokens, secrets, or privileged actions** inside standalone `/p/` HTML; rely on static `<script type="module">` virtual `@omniweaver/apps/*` and `@omniweaver/records/*` imports plus `window.omni.i18n` and `window.omni.storage`.

## 5. Mandatory Verification
1. Run `app_check({ appId: "pages" })` when modifying the `pages` package, or verify page compilation on `pages.save`.
2. Confirm every color rule resolves cleanly in both `:root` (light) and `:root[data-theme="dark"]` (dark) with zero hardcoded single-theme backgrounds, and supports `<768px`, `768-1023px`, and `>=1024px` viewports.
