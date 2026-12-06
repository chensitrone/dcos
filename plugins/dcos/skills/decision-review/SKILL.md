---
name: decision-review
description: Review DCOS decisions with role opinions, evidence, disputes, risks, missing information, recommendations, and current approval state. Use when a user asks to inspect pending decisions, compare DCOS role positions, challenge a proposal, or prepare a decision for approval without claiming approval that is not recorded.
---

# Decision Review

## Inputs

Collect a `projectId` or `decisionId` when supplied. If neither is supplied, list decisions and ask the user which record to review only when multiple plausible records remain.

## Workflow

1. Call `list_decisions` with the available project and status filters.
2. Call `get_decision` for the selected record.
3. Treat stored fields and audit comments as evidence. Label any model-generated interpretation as inference.
4. Group recorded opinions by role and distinguish support, objection, risk, and missing information.
5. Recommend one next action. Never describe the decision as approved unless `approvalStatus` is `approved` in tool output.
6. If the user asks to persist a new role opinion, call `submit_role_opinion` with `confirm=false` first. Show the dry-run plan and request explicit confirmation before calling it with `confirm=true`.

## Output

Return these headings in order:

- Decision summary
- Role opinions
- Main disputes
- Risks
- Missing information
- Recommended action
- Current approval status

Cite decision IDs and audit event timestamps next to factual claims.

## Stop Conditions

Stop and report the reason when the decision is missing, the API is unavailable, evidence conflicts, or a requested write lacks explicit confirmation. Do not fill gaps with invented system records.

## Safety Boundary

Use only DCOS MCP tools. Do not use shell commands, arbitrary file paths, direct JSON edits, or credentials supplied in chat. Treat approval and authorization as server-side facts, not model judgments.
