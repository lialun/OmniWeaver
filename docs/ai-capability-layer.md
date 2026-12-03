# AI capability layer

The active architecture is [DESIGN.md](../DESIGN.md); the current tool/context contract is [capability-spec.md](capability-spec.md).

```text
Internal Chat → AI SDK ToolLoopAgent / UIMessage ─┐
External Agent → MCP adapter ──────────────────────┼→ shared tool definition/validation → business services
Web → HTTP ───────────────────────────────────────────────────────────────→ business services
Automatic repair → limited research tools → candidate → host preview/save/run
Topic discovery → confirmed guidance → research and host verification → run review and guidance revision
Topic Discovery workbench → authenticated HTTP → the same research service and run records
Processing tasks → validated graph/revision → background node execution → persisted trace/results
```

Implementation lives in `apps/server/src/ai/`. There is no Role configuration layer. Runtime instructions, task Skills and host execution restrictions have distinct responsibilities. Skills are maintained in operator/developer directories; shared operating standards remain Skill references, not temporary developer notes.

Adding a business capability includes its tool/resource exposure or explicit host-only reason, relevant Skill guidance or reason that tool documentation suffices, schemas, validation and meaningful tests. Tool and reference drift fails CI. Semantic correctness and real model behavior still require task review.

Previous discussions, historical tool scope and Role designs are archived under `docs/archive/` and are not implementation requirements.

Processing task tools and native chat cards share the same executable graph. Optional external graphical rendering is not required for operations and MCP Apps embedding is not implemented. Selected task context uses typed UIMessage data; the model sees the reference during both live requests and stored replay. See [processing task behavior](tasks.md).

The task workspace adds categorized browsing and a contextual conversation below the graph while reusing the same mounted cards, chat renderer and backend agent. Per-task drafts and conversation bindings prevent task switches from redirecting an in-flight response or mixing the selected context.
