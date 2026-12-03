# Contributing

Read [AGENTS.md](AGENTS.md) for setup, architecture and verification. Operator Skills explain source, authentication-driver and adapter work; developer Skills explain framework changes. A new site usually needs dynamic code, not kernel changes.

Use Node.js 24.12+ and install with `npm ci --ignore-scripts`, then `npm run skills:sync`. Run check, tests and build. Web/Docker changes need their additional checks.

Keep changes small and direct. Include shared validation, AI exposure, guidance changes and behavior tests when the capability changes. Avoid committing secrets, local configuration, generated Skill links, build output or unrelated work.

In your PR explain the observable behavior, AI/Skill/documentation impact and verification. Intentional tool API changes update the reviewed fixture with `npm run ai:contract:update`. Preserve meaningful regression tests when moving code.

The repository license is not yet selected. Do not assume a particular license or add one without the maintainer's decision.
