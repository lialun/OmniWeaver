---
name: example-task
description: Describe the task and the trigger that should select this Skill.
metadata:
  omniweaver-tools: 'existing_tool_name'
  omniweaver-references: 'omniweaver-overview:references/architecture.md'
---

# Task

Explain the result this task should achieve and the important non-obvious constraints.

## Use and boundaries

Describe applicable requests and the nearest task that belongs elsewhere.

## Before acting

Read `omniweaver-overview:references/architecture.md` before choosing an implementation location, then query the current contract. Link only the task's relevant maintained references using their owner Skill/path.

## Work

Describe the essential steps and decision criteria. Reference real tools; keep field schemas in their executable definition.

## Verify

Specify observable evidence and a representative failure that must not be reported as success.

## Failure and handoff

Explain recoverable states, when to stop, and where another Skill or human input is required.

## Limits

List task-specific forbidden or host-only actions. Do not repeat platform-wide rules already supplied by base guidance.
