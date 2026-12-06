---
name: task-orchestration
description: Convert an approved DCOS decision into a controlled execution-task plan with owner, dependencies, acceptance criteria, risk, and status. Use when a user asks to plan or create work from a decision, while preventing unapproved decisions and high-impact actions from entering execution without confirmation.
---

# Task Orchestration

## Inputs

Require a `decisionId`, task title, owner, dependencies, acceptance criteria, and risk level. Ask only for fields that cannot be derived safely from the approved decision.

## Workflow

1. Call `get_decision` and verify `approvalStatus` is `approved`.
2. Stop if the decision is pending, rejected, missing, or has conflicting evidence.
3. Produce a task plan containing owner, dependencies, acceptance criteria, initial status, risk, and linked decision.
4. For high-risk or externally visible work, state the impact and request explicit confirmation.
5. Call `create_execution_task` with `confirm=false` to validate and preview the exact write.
6. Show the returned plan. Call again with `confirm=true` only after the user explicitly approves that exact plan.
7. Report whether the API created, reused, or rejected the task. Never infer success from the request alone.

## Output

Return the decision ID, task ID, owner, dependencies, acceptance criteria, risk, planned initial status, confirmation state, and API result.

## Stop Conditions

Stop on an unapproved decision, missing owner or acceptance criteria, unavailable API, state conflict, authentication failure, or absent confirmation. Do not downgrade risk to continue.

## Safety Boundary

Use only DCOS MCP tools. Never execute the task, invoke an Agent, run shell commands, accept arbitrary paths, or bypass the DCOS API and state machine.
