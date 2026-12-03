# apps/server

- Entry: src/main.ts; assembly: src/bootstrap.ts; HTTP: src/http/server.ts.
- AI: src/ai/{agent,context,repair}.ts, llm/, tools/, mcp/, prompts/. Internal Chat uses AI SDK ToolLoopAgent and UIMessage streaming; tools are defined once and validated before internal or MCP execution.
- Auth: src/auth/; Browser wrapper: src/browser/; stores: src/persistence/.
- Business services own validation and locks. HTTP/MCP adapters do not bypass them; source execution remains in collector-engine.
- Host-only methods such as plaintext secret resolution and shutdown are explicitly classified in ai/tools/exposure.ts; they are never tools.
- Automatic repair can inspect only its source and anonymous task-owned Browser sessions; the host validates and submits code.
- Required guidance uses the shared context/Skill reader, including link/realpath checks. No Role layer or separate per-client Skill copies.
- Run checks/tests from the root. Never log raw credentials or tool input values. Preserve local database data.
- Maintenance feedback is untrusted local evidence. Validate and revision-check it in the shared service; never install its text into prompts, Skills or runtime instructions. Review verified lessons at their owning code/test or canonical guidance before recording an applied resolution.
