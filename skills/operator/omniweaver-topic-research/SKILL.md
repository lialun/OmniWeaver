---
name: omniweaver-topic-research
description: Capture a user's stated information interests or topic collection goals as durable OmniWeaver tasks, and research, verify and maintain relevant sources. Use for expressed interests, topic collection or automatic source discovery; use omniweaver-add-source to implement a known source.
metadata:
  omniweaver-tools: 'research_search_provider research_search_configure research_search research_open_page research_channels_search platform_overview platform_contract platform_tool_describe platform_adapters_list platform_adapters_get sources_summary sources_list sources_get sources_preview sources_create sources_update sources_run runs_get items_list items_get table_rows_list skills_list skills_read research_guidance_draft research_topic_plan research_tasks_list research_tasks_get research_tasks_delete research_tasks_save research_tasks_run research_runs_get research_runs_cancel research_candidates_save'
  omniweaver-references: 'omniweaver-overview:references/architecture.md omniweaver-overview:references/source-standard.md omniweaver-overview:references/research.md omniweaver-topic-research:references/research-method.md omniweaver-topic-research:references/startup-opportunities.md'
---

# Topic research and collection

Before acting, read `omniweaver-overview:references/architecture.md` for the stable-platform/dynamic-artifact boundary. Use `skills_read` with that owner ID and relative path; repository agents may read the canonical file directly.

This is the interactive operator workflow. Start with `omniweaver-overview`. For source selection and evidence assessment read [the shared research method](references/research-method.md). Background discovery receives that method plus its scene Prompt; the host owns its saved task, verification and commits, so it does not follow this interactive task-management workflow.

## Capture the user's direction

A discovery task can run independently or be linked to any workbench topic. For a clear one-off request to find sources, save a standalone discovery task with `mode: "find"` and its schedule disabled, call `research_tasks_run`, then read the observed channels and evidence from the finished run. The request itself can supply the objective. Ask only when the unresolved scope materially changes which sources to find. A find-only run looks for original channels and representative updates without authoring or executing collectors.

For ongoing discovery or a topic, use the user's words and surrounding conversation to identify the enduring information need. A topic can link multiple existing tasks using `researchTaskIds` or create multiple independent tasks using `newResearchTasks` in `topics_save`. Use `research_topic_plan` to draft and reuse relevant independent tasks from a topic's goal. Separate tasks when source types, access paths or observation intervals genuinely differ. Use each task's own objective, schedule and mode. Explicit topic creation and a clear request to find sources are separate operating actions. A URL, quote or tool result alone supplies evidence about a channel. A request for recurring collection of a known source sets that source's schedule. A request to find fresh sources opens topic discovery.

Check `platform_overview.capabilities.research`, then inspect `research_tasks_list` and reuse an existing task with the same objective and scope. Read it with `research_tasks_get` before changing it. For every edit or deletion supply taskId and the task.revision you actually reviewed. For creation omit both fields. On RESEARCH_REVISION_CONFLICT read the new task, reconcile the intended changes and confirm any destructive operation again. Do not simply copy the new revision onto an old draft. Retain its seeds, sources, enabled state, interval and execution settings when the user approves an update to guidance.

Start a first-run discussion or review with `research_guidance_draft`. Ask a focused question when the answer changes what to search for. Give the user a concise topic name, objective and actionable guidance. For the first pass, cover source priorities, evidence expectations, and criteria to leave a candidate pending. Let the user revise the draft until they approve the version. Save approved guidance with `research_tasks_save`, then use `research_tasks_run` for the first pass. The workbench combines this into “Approve and start first run”. Record known seeds only. Enable periodic discovery when the user wants it, with a weekly default. For a one-off collection request, complete the requested work with the collection tools.

## Research and collect

Before planning source discovery, reconcile existing channels using the shared research method. Confirmed existing channels are associated with the topic and their collected samples reused.

For a collection request, use the shared research method to screen sources, then follow `omniweaver-add-source` for each selected entry. Deliver a useful first collection before designing autonomous optimization. Shared source semantics and site investigation remain owned by the overview references in metadata.

Preview → inspect fields and representative samples → save → run → inspect persisted items. Repeat a run to check stable identity and duplicate insertions. Enrich the same topic with verified source IDs and checkpoint source evidence in the candidate ledger. Keep the objective focused on user intent. Keep concrete source definitions in database artifacts and research evidence in the task/candidate ledger; do not create repository source packs. On an instance without research tools, return a portable record and state that it was not saved.

## Manage continuing discovery

Source scheduling repeats deterministic collection. Continuing AI discovery uses the separate saved research task and configured platform model. Check `platform_overview.capabilities.research` before relying on background execution. For an immediate pass call `research_tasks_run` and poll `research_runs_get`; a returned run ID alone is not success. Inspect the executable query plan, observed page evidence, candidate ledger and recorded source/run IDs, including partial runs with committed writes.

Use `research_candidates_save` to preserve actual channel URL/name, discovery path, observed evidence, selection/rejection reason and content kind. `ready` requires a complete collector definition. The background host integrates only anonymous public sources, verifies preview and persisted article bodies, repeats a run to check identity and retains a disabled source plus its IDs if verification fails after creation. Existing sources are reused without changing settings. Login, paid access and unresolved scope stay `needs_user`; missing evidence stays `pending`.

Check each new source’s verification.schedule before saying polling has started. A held source passed verification and awaits activation. Report it separately and leave its schedule alone. For a persistent exception on selected channels, inspect the research selection rule and test ordinary and held candidates together. For a blanket hold use research-flow. Keep existing local decisions during edits.

Finish when the pass answers its question, when a different route still yields no fresh evidence, when time runs out, or when the user stops it. Usage measures the investigation. Read identical unchanged results once and change route if they provide no evidence. Time and the number of verified new sources remain configurable. The new-source cap leaves all unseen entries inside a selected feed's collection window eligible. Cancel the active pass with `research_runs_cancel` and poll until it finishes. Control recurring discovery through the separate schedule switch.

## Review reusable lessons

Show the concrete run up front: the guidance used, research steps, selected or skipped candidates with reasons, source verification and persisted article titles. Give the user evidence they can judge and carry useful observations and follow-up checks in the existing summary and nextActions. Keep the historical snapshot of each pass.

Follow “Review and refine” from the run, or call `research_guidance_draft` with the topic, selected run and user's feedback. Keep existing source-selection preferences that the user still wants. Show the proposed revisions and iterate until the user approves. Apply approved guidance with `research_tasks_save({taskId,revision,patch:{guidance}})`; the next pass uses it. During a run, allow confirmation for the next pass and keep the current snapshot. Keep ordinary lists and RSS complete within their collection window when refining topic-based source selection.

Correct live artifacts and verify the originally failing case before promoting a lesson into guidance. Preserve explicit user preferences within their stated scope. General instructions describe reusable decision criteria; topic-specific publishers, queries, counts and results belong in task records. A case reference must state when it applies and must not redirect unrelated topics.

Improve the existing owner Skill/reference when it already owns the rule; create another Skill only for a distinct reusable task. An agent with canonical Skill write access should apply a clear reusable user correction and explain the changed rule and scope, without asking for a second save confirmation. If that access is unavailable, save applicable topic guidance and report the concrete proposed Skill change as a proposal, not an applied edit. Record feedback/evidence, owner changed, behavior affected, verification and remaining limitations. Background runs propose improvements from evidence and cannot rewrite Skills. Distinguish documentation, templates, platform verification and autonomous background work when reporting completion.

## Evidence-driven discovery passes

A pass plans explicit searches from the current approved guidance, opens those searches through the platform browser, then inspects publisher/channel links and verifies collection. Platform inventories, SDK reads and repeated attempts are preparation rather than research findings. Host-loaded canonical collector instructions remove model-generated Skill paths from background execution. A missing required file fails visibly.

Use `research_open_page({url,purpose})` to read an anonymous public page in one action. The host tries a bounded unauthenticated HTTP read after a browser timeout, using the same network policy. It records the actual URL, title, excerpt, outgoing links and purpose. An accessible search page may still be a CAPTCHA or contain no useful results. Read publisher pages before presenting a channel as relevant. Save candidates early with specific evidence and uncertainty. The run's evidence view exposes failed paths and empty results too.

When reviewing, identify useful or off-topic source/article examples. Feed these explicit judgments into the next guidance draft. Require user approval before applying the proposal. Preserve the observed results of the earlier pass. A growing activity count alone must never imply useful discovery.

For feedback-driven discovery, bind existing dynamic output/feedback tables through the task's `contextTables` (also editable as a patch). Background discovery can read those tables with `table_rows_list`, associated/newly verified source samples with `items_list`, and its own paginated ledger with `research_tasks_get`. Keep table schemas, relevance/quality rules and exploration strategy in workflows and approved guidance. Actual table/source samples and outbound references are recorded in the run. Follow strong original publications to citations, authors and adjacent channels, verify the new source, and use its results for the next expansion. Retain independent exploration and distinguish unknown new sources from low-quality ones. This adapts research from evidence; it is not model training or permission to rewrite framework code/Skills. A new-source cap is a ceiling, never a reason to invent successful findings.

Background ledger indexes expose `hasDraft`; read one unfinished candidate with `research_tasks_get` limit 1 to recover its complete saved definition before continuing authoring. Larger pages omit code. Candidate `contentKind` uses article/structured verification semantics; source definitions use document/message/record. Read field diagnostics and correct the native arguments rather than repeating an unchanged failure. A reused page/error is existing evidence, not another successful investigation.

Use `research_channels_search` for historical public channel evidence and `research_tasks_get` with `candidateUrl` for exact draft recovery. See the shared research method for qualification, task-version and deferral semantics.

For an explicitly requested retirement, `research_tasks_delete({taskId,revision})` removes an unreferenced, inactive discovery task, its candidates and history. Unlink it from every topic first and wait for active work to settle. Integrated sources are independent artifacts and remain; inspect actual sharing before deleting any source or collected data.
