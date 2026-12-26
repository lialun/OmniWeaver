# Security Policy

## Reporting a Vulnerability

Use the repository's private vulnerability reporting channel if available. If no private channel is visible, open a minimal public issue without exploit details, credentials, tokens, cookies, database dumps, or personal data to request a confidential contact.

Include the affected commit, deployment topology, impacted security boundary, expected behavior, and a minimal reproduction using synthetic data.

## Security Model & Operating Boundaries

- **Administrative Gateways**: The unified `omniweaver` container binds to loopback (`127.0.0.1`) by default and protects Web Workbench routes with strict `Host` allowlists, `Origin` / `Sec-Fetch-Site` cross-site checks, and `X-OmniWeaver-UI` guards; `/mcp` (development MCP) and `/api/mcp` (business MCP) strictly require scoped `mcp_clients` Bearer tokens (`dev` vs `app`, or an optional headless `API_TOKEN`). Keep instances bound to loopback (`127.0.0.1`) unless protected by a trusted network or authenticated reverse proxy.
- **Object-Capability & Single-Owner Isolation**:
  - Runtime app and record capabilities derive strictly from Principal ownership and statically verified virtual `import` edges (`public.platform_edges`), never self-declared permission lists.
  - `ctx.db` enforces single-owner table boundaries in `app_data` (`TABLE_NOT_OWNED` on cross-app SQL).
  - `ctx.files` enforces per-app (`data/files/apps/<appId>/`) physical path isolation; cross-owner copying requires an owner-signed `FileGrant`.
  - Standalone public topic pages (`/p/:appId/:pageId`) enforce server-side RPC whitelists derived from the page's compiled virtual `import`s and scope media cookies strictly to `Path=/files/apps/<appId>`.
- **Secrets Hygiene**: Store runtime API keys, cookies, and webhook URLs exclusively in the encrypted Vault (`public.platform_secrets`). Never commit `.env` files, credentials, or browser session state.
- **Package Review**: Before publishing or installing third-party application packages, audit all executable code and data flows against the `platform/security-review` checklist. See [Object Capabilities, File Isolation & Security Review](docs/base/connectors-and-security.md) and [Self-Hosted Deployment](docs/operations/deployment.md).
