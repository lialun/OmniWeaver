# Contributing

Start with the [platform architecture](docs/platform-architecture.md) to locate your change and [DESIGN.md](DESIGN.md) to trace the current implementation. See [AGENTS.md](AGENTS.md) for setup and verification. Operator Skills explain source, authentication-driver and adapter work; developer Skills explain framework changes. A new site usually needs dynamic code, not kernel changes.

Use Node.js 24.12+ and install with `npm ci --ignore-scripts`, then `npm run skills:sync`. Install Chromium as described in AGENTS.md before the default test suite. Run check, tests and build. Web/Docker changes need their additional checks.

When an AI-assisted change genuinely needs a new host capability, reproduce the missing behavior with a fictitious fixture in a separate development checkout. Keep the production process and its credentials out of the checkout. Review the proposed patch, negative tests, client parity, resource cost and rollback before releasing an image. Run `npm run test:runtime:standard` and `npm run test:deployment:standard` for standard execution changes. Enhanced execution has its own privileged test environment. Neither the internal agent nor the public MCP service edits the repository or publishes releases.

Keep changes small and direct. Include shared validation, AI exposure, guidance changes and behavior tests when the capability changes. Avoid committing secrets, local configuration, generated Skill links, build output or unrelated work.

In your PR explain the observable behavior, AI/Skill/documentation impact and verification. Intentional tool API changes update the reviewed fixture with `npm run ai:contract:update`. Preserve meaningful regression tests when moving code.

OmniWeaver is licensed under the [MIT License](LICENSE). Contributions are submitted under the same license; preserve applicable copyright and third-party license notices.

## Module design and marketplace contributions

Use the [module handbook](docs/modules/README.md) and [template](docs/modules/template.md) to document boundaries, an actual user operation, persistence, failure recovery and tests. The [marketplace design](docs/modules/marketplace.md) is the first worked example.

Each community application lives in one flat `marketplace/<name>.json` file. See the [package guide](docs/marketplace.md). Run `npm run marketplace:check` before proposing a change. Review all executable content, data bindings, licenses and permission changes. Include a synthetic success and failure case. A new implementation must keep existing consumers working or provide a migration path.

## Releasing official applications

Application files live under `apps/server/applications/<id>/`. Declare prompt files and policy modules in the package manifest. A behavior or manifest change requires a new application version. Run `npm run applications:check -- HEAD` when editing locally. Before release compare against the full commit of the last published version. The check uses only local Git objects. A new package with no earlier manifest has no comparison baseline. See the [application guide](docs/applications.md) for the installation and review flow.
