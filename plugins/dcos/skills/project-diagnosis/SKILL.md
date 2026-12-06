---
name: project-diagnosis
description: Diagnose DCOS project status, blockers, pending decisions, governance gaps, and execution risks using current local evidence. Use when a user asks for project health, top blockers, unresolved decisions, stalled tasks, or the safest next steps without automatically changing state.
---

# Project Diagnosis

## Inputs

Use `projectId` when supplied. If absent, call `list_projects` and select only when one project is unambiguous; otherwise ask the user to choose.

## Workflow

1. Call `get_project` to obtain current item counts, statuses, and recent activity.
2. Call `list_decisions` for the project.
3. Inspect unresolved and blocked records before completed records.
4. Rank issues by impact, evidence strength, dependency pressure, and age. Do not invent quantitative confidence.
5. Recommend the smallest safe next action for each top issue.
6. Do not call write tools. If the user later asks to act, hand off to `decision-review` or `task-orchestration` as appropriate.

## Output

Return:

- Project snapshot
- Top three blockers
- Pending decisions
- Execution risks
- Evidence for each finding
- Recommended next steps

Distinguish stored evidence, rule-derived conclusions, and model inference.

## Stop Conditions

Stop when the project is missing, the API is unavailable, or evidence is too incomplete to rank issues reliably. State exactly what is missing.

## Safety Boundary

Remain read-only. Do not modify project state, approve decisions, create tasks, use shell commands, access arbitrary files, or claim that a recommendation was executed.
