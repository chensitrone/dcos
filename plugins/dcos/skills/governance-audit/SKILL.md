---
name: governance-audit
description: Query and explain DCOS project, decision, role-opinion, approval, and task audit trails in deterministic order. Use when a user asks what happened, who recorded an opinion, why a status changed, whether evidence supports a claim, or requests a governance timeline without modifying history.
---

# Governance Audit

## Inputs

Use a `decisionId` when provided. Otherwise use `projectId` and optional time or status constraints to locate the relevant decision first.

## Workflow

1. Call `get_audit_timeline` for the selected decision.
2. Preserve the tool's deterministic timestamp and sequence ordering.
3. Separate each statement into one of: stored evidence, system-derived status, or model inference.
4. Identify missing links, contradictory records, repeated actions, and unresolved approvals.
5. Do not alter, delete, repair, or fabricate events.

## Output

Return:

- Scope and identifiers
- Deterministic timeline
- Recorded evidence
- Derived status
- Inferences, clearly labeled
- Gaps or contradictions

Include event timestamps, actor roles, event types, and source record IDs.

## Stop Conditions

Stop if the decision does not exist or the source is unavailable. If timestamps are invalid or tied, preserve the server-provided sequence and flag the limitation.

## Safety Boundary

This workflow is read-only. Do not call write tools, use shell commands, access arbitrary paths, or represent inferred intent as an audit fact.
