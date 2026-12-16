# Reporting a security issue

Use the repository's private vulnerability reporting channel if it is available. If you cannot find a private channel, ask a maintainer for a confidential contact using a public issue containing no incident details. Do not post credentials, request headers, database exports, browser profiles, personal data or a working exploit in public issues.

Include the affected revision, deployment mode, operating system, impacted boundary, expected result and a minimal example using fictitious data. State whether you observed a problem with the platform, an application package, an installed workflow or an external service. Use an isolated environment under your control.

## Operating boundaries

- Treat access to the workbench and paired MCP clients as administrative access. Full and compact MCP provide equivalent authority. Keep the instance private and revoke unused clients.
- Review applications, their tool descriptions, workflows, service destinations and requested grants before installation or upgrade. Only trusted administrators should write to release directories.
- Keep .env files, databases, backups, credentials, collected assets and user-modified packages outside public source archives. Rotate exposed credentials through the relevant provider.
- Choose the deployment mode for the trust boundary. Standard execution assumes a single trusted administrative domain. Review the [deployment guide](docs/deployment.md) and [runtime documentation](packages/runtime/README.md) before accepting code from others.
- Before upgrading, back up persistent data, rehearse schema changes on a copy, and verify application state and grants. Local operation resets discard edits. Keep any export you need before resetting.
