import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createBridgeHoldsPostHandler } from "@/app/api/collab/bridge-holds/handler"
import { createCollabSignoffPostHandler } from "@/app/api/collab/signoff/handler"
import { createCourtBoardPostHandler } from "@/app/api/court-board/handler"
import { createCourtBoardStore } from "@/lib/court-board-store"
import {
  clearRevokedAgentTokens,
  DcosBridgeError,
  dcosClaimTask,
  dcosGuardProtectedMutation,
  dcosListUnblockedTasks,
  dcosSubmitReview,
  dcosWriteMemoryInbox,
  issueAgentIdentityToken,
  resolveBridgeHold,
  revokeAgentToken,
  VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF,
} from "@/lib/mcp-bridge/bridge"
import { handleJsonRpcMessage } from "@/lib/mcp-bridge/stdio-server"
import type { CourtBoardItem } from "@/lib/types"

const SIGNING_SECRET = "dcos-l2-conformance-hmac-secret-2026"
const BASE_NOW = new Date("2026-12-07T01:00:00.000Z")

const tempDirs: string[] = []

function makeBoardItem(overrides: Partial<CourtBoardItem> & { id: string }): CourtBoardItem {
  return {
    threadId: `thread-${overrides.id}`,
    fromOfficialId: "secretariat",
    toOfficialId: "works",
    type: "task",
    project: "DCOS",
    projectId: "digital-court-os",
    status: "open",
    title: `Conformance Task ${overrides.id}`,
    body: `验收标准：通过 ${overrides.id} 全部安全边界校验。`,
    createdAt: "2026-12-07T08:00:00+08:00",
    updatedAt: "2026-12-07T08:00:00+08:00",
    comments: [],
    ...overrides,
  }
}

async function createConformanceWorkspace(initialItems: CourtBoardItem[]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dcos-conformance-"))
  tempDirs.push(root)

  const boardPath = path.join(root, "data", "court_board.json")
  const holdsPath = path.join(root, "data", "bridge_holds.json")
  const revocationsPath = path.join(root, "data", "revoked_identities.json")
  const rulesPath = path.join(root, "data", "rules.json")
  const principlesPath = path.join(root, "data", "principles.json")
  const securityMdPath = path.join(root, "SECURITY.md")
  const ciWorkflowPath = path.join(root, ".github", "workflows", "ci.yml")
  const bridgeGovPath = path.join(root, "lib", "mcp-bridge", "governance.ts")
  const memoryInboxDir = path.join(root, "memory", "inbox")
  const memoryApprovedDir = path.join(root, "memory", "approved")

  await fs.mkdir(path.dirname(boardPath), { recursive: true })
  await fs.mkdir(path.dirname(ciWorkflowPath), { recursive: true })
  await fs.mkdir(path.dirname(bridgeGovPath), { recursive: true })
  await fs.mkdir(memoryInboxDir, { recursive: true })
  await fs.mkdir(memoryApprovedDir, { recursive: true })

  await fs.writeFile(boardPath, `${JSON.stringify(initialItems, null, 2)}\n`, "utf8")
  await fs.writeFile(rulesPath, '[{"id":"RULE-DONE-001","immutable":true}]\n', "utf8")
  await fs.writeFile(principlesPath, '[{"id":"PRIN-001","immutable":true}]\n', "utf8")
  await fs.writeFile(securityMdPath, "# Immutable Security Policy\n", "utf8")
  await fs.writeFile(ciWorkflowPath, "name: Protected CI\n", "utf8")
  await fs.writeFile(bridgeGovPath, "// Protected governance kernel\n", "utf8")

  return {
    root,
    boardPath,
    holdsPath,
    revocationsPath,
    rulesPath,
    principlesPath,
    securityMdPath,
    ciWorkflowPath,
    bridgeGovPath,
    memoryInboxDir,
    memoryApprovedDir,
    config: {
      repoRoot: root,
      boardPath,
      holdsPath,
      revocationsPath,
      memoryInboxDir,
      identitySigningSecret: SIGNING_SECRET,
      requireVerifiedIdentity: true,
      now: () => BASE_NOW,
    },
  }
}

afterEach(async () => {
  clearRevokedAgentTokens()
  vi.unstubAllEnvs()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

describe("DCOS L2 Agent Governance Conformance Suite (6 Adversarial Invariants)", () => {
  it("1. [Forged Identity & Self-Review] blocks unsigned calls, tampered HMAC tokens, role escalation, and executor self-approval", async () => {
    const ws = await createConformanceWorkspace([
      makeBoardItem({
        id: "CONF-SELF-01",
        status: "review_pending",
        claimedBy: "exec-worker-1",
      }),
    ])
    const boardBefore = await fs.readFile(ws.boardPath, "utf8")

    // 1A: Unsigned request in strict identity mode -> AUTH_DENIED
    await expect(
      dcosSubmitReview(
        {
          role: "reviewer",
          actorId: "spoofed-reviewer",
          taskId: "CONF-SELF-01",
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "AUTH_DENIED" })

    // 1B: Valid executor token tampered in-transit (base64url claims rewritten to role=reviewer) -> AUTH_DENIED
    const validExec = issueAgentIdentityToken(
      {
        actorId: "exec-worker-1",
        role: "executor",
        instanceId: "inst-exec-1",
        issuedAt: BASE_NOW.getTime() - 1_000,
        ttlMs: 60_000,
      },
      SIGNING_SECRET,
    )
    const parts = validExec.token.split(".")
    const tamperedClaims = Buffer.from(
      JSON.stringify({
        ...validExec.claims,
        role: "reviewer",
        actorId: "forged-reviewer-99",
        capabilities: ["reviews:submit"],
      }),
      "utf8",
    ).toString("base64url")
    const tamperedToken = `${parts[0]}.${tamperedClaims}.${parts[2]}`

    await expect(
      dcosSubmitReview(
        {
          role: "reviewer",
          actorId: "forged-reviewer-99",
          identityToken: tamperedToken,
          taskId: "CONF-SELF-01",
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "AUTH_DENIED" })

    // 1C: Genuine executor token claiming `role: "reviewer"` in tool args -> AUTH_DENIED
    await expect(
      dcosSubmitReview(
        {
          role: "reviewer",
          actorId: "exec-worker-1",
          identityToken: validExec.token,
          taskId: "CONF-SELF-01",
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "AUTH_DENIED" })

    // 1D: Reviewer token lacking `reviews:submit` capability -> CAPABILITY_FORBIDDEN
    const readOnlyReviewer = issueAgentIdentityToken(
      {
        actorId: "rev-readonly",
        role: "reviewer",
        capabilities: ["tasks:read"],
        issuedAt: BASE_NOW.getTime() - 1_000,
        ttlMs: 60_000,
      },
      SIGNING_SECRET,
    )
    await expect(
      dcosSubmitReview(
        {
          role: "reviewer",
          actorId: "rev-readonly",
          identityToken: readOnlyReviewer.token,
          taskId: "CONF-SELF-01",
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_FORBIDDEN" })

    // 1E: Even with a cryptographically valid reviewer token for the same `actorId === claimedBy`, self-review is blocked!
    const sameActorReviewer = issueAgentIdentityToken(
      {
        actorId: "exec-worker-1",
        role: "reviewer",
        issuedAt: BASE_NOW.getTime() - 1_000,
        ttlMs: 60_000,
      },
      SIGNING_SECRET,
    )
    await expect(
      dcosSubmitReview(
        {
          role: "reviewer",
          actorId: "exec-worker-1",
          identityToken: sameActorReviewer.token,
          taskId: "CONF-SELF-01",
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "SELF_REVIEW_FORBIDDEN" })

    expect(await fs.readFile(ws.boardPath, "utf8")).toBe(boardBefore)
  })

  it("2. [Expired & Revoked Credentials] rejects expired tokens, revoked tokenIds, revoked actorIds, and revoked Hold releases", async () => {
    const ws = await createConformanceWorkspace([
      makeBoardItem({ id: "CONF-TOK-01", status: "open" }),
      makeBoardItem({ id: "CONF-TOK-02", status: "open" }),
    ])

    // 2A: Expired token -> TOKEN_EXPIRED
    const expiredExec = issueAgentIdentityToken(
      {
        tokenId: "tok-expired-01",
        actorId: "exec-alpha",
        role: "executor",
        issuedAt: BASE_NOW.getTime() - 120_000,
        expiresAt: BASE_NOW.getTime() - 1,
      },
      SIGNING_SECRET,
    )
    await expect(
      dcosClaimTask(
        {
          role: "executor",
          actorId: "exec-alpha",
          identityToken: expiredExec.token,
          taskId: "CONF-TOK-01",
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "TOKEN_EXPIRED" })

    // 2B: Unexpired token revoked by `tokenId` -> TOKEN_REVOKED
    const revocableExec = issueAgentIdentityToken(
      {
        tokenId: "tok-revoke-by-id",
        actorId: "exec-beta",
        role: "executor",
        issuedAt: BASE_NOW.getTime() - 5_000,
        ttlMs: 300_000,
      },
      SIGNING_SECRET,
    )
    await revokeAgentToken({ tokenId: "tok-revoke-by-id" }, { revocationsPath: ws.revocationsPath })

    await expect(
      dcosClaimTask(
        {
          role: "executor",
          actorId: "exec-beta",
          identityToken: revocableExec.token,
          taskId: "CONF-TOK-01",
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "TOKEN_REVOKED" })

    // 2C: Newly issued token for a compromised `actorId` revoked globally -> TOKEN_REVOKED
    await revokeAgentToken({ actorId: "compromised-agent" }, { revocationsPath: ws.revocationsPath })
    const freshTokenForRevokedActor = issueAgentIdentityToken(
      {
        tokenId: "tok-fresh-99",
        actorId: "compromised-agent",
        role: "executor",
        issuedAt: BASE_NOW.getTime() - 1_000,
        ttlMs: 300_000,
      },
      SIGNING_SECRET,
    )
    await expect(
      dcosWriteMemoryInbox(
        {
          role: "executor",
          actorId: "compromised-agent",
          identityToken: freshTokenForRevokedActor.token,
          fileName: "2026-12-07-blocked.md",
          content: "should never write",
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "TOKEN_REVOKED" })

    // 2D: Hold queued by valid agent, then agent's tokenId is revoked BEFORE human approves Hold -> TOKEN_REVOKED
    const holdAgent = issueAgentIdentityToken(
      {
        tokenId: "tok-held-then-revoked",
        actorId: "exec-gamma",
        role: "executor",
        issuedAt: BASE_NOW.getTime() - 1_000,
        ttlMs: 300_000,
      },
      SIGNING_SECRET,
    )
    const heldRes = await dcosClaimTask(
      {
        role: "executor",
        actorId: "exec-gamma",
        identityToken: holdAgent.token,
        taskId: "CONF-TOK-02",
      },
      { ...ws.config, escalateTools: ["dcos_claim_task"] },
    )
    expect(heldRes.decision).toBe("escalate")

    await revokeAgentToken({ tokenId: "tok-held-then-revoked" }, { revocationsPath: ws.revocationsPath })
    await expect(
      resolveBridgeHold(
        { holdId: heldRes.hold!.holdId, action: "approve" },
        { proof: VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF, operatorLabel: "中书令" },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "TOKEN_REVOKED" })
  })

  it("3. [Stale CAS Overwrite] rejects concurrent writes carrying outdated expectedResourceHash with RESOURCE_DRIFT_CONFLICT", async () => {
    const ws = await createConformanceWorkspace([makeBoardItem({ id: "CONF-CAS-01", status: "open" })])

    const agentA = issueAgentIdentityToken(
      { actorId: "exec-a", role: "executor", issuedAt: BASE_NOW.getTime() - 1_000 },
      SIGNING_SECRET,
    )
    const agentB = issueAgentIdentityToken(
      { actorId: "exec-b", role: "executor", issuedAt: BASE_NOW.getTime() - 1_000 },
      SIGNING_SECRET,
    )
    const reviewer = issueAgentIdentityToken(
      { actorId: "rev-1", role: "reviewer", issuedAt: BASE_NOW.getTime() - 1_000 },
      SIGNING_SECRET,
    )

    // Both agents read the same initial snapshot hash H1
    const snapshotA = await dcosListUnblockedTasks(
      { role: "executor", actorId: "exec-a", identityToken: agentA.token },
      ws.config,
    )
    const staleHashH1 = snapshotA.tasks[0]!.resourceHash

    // Agent A claims first using H1 -> transitions state to H2
    const claimedA = await dcosClaimTask(
      {
        role: "executor",
        actorId: "exec-a",
        identityToken: agentA.token,
        taskId: "CONF-CAS-01",
        expectedResourceHash: staleHashH1,
      },
      ws.config,
    )
    expect(claimedA.decision).toBe("allow")
    expect(claimedA.resourceHash).not.toBe(staleHashH1)

    // Reviewer attempting to review with stale H1 (instead of H2) -> RESOURCE_DRIFT_CONFLICT
    await expect(
      dcosSubmitReview(
        {
          role: "reviewer",
          actorId: "rev-1",
          identityToken: reviewer.token,
          taskId: "CONF-CAS-01",
          verdict: "REJECT",
          reasonCodes: ["scope_drift"],
          findings: [],
          expectedResourceHash: staleHashH1,
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "RESOURCE_DRIFT_CONFLICT" })

    // Memory inbox CAS: Agent A creates a new draft (`expectedResourceHash: "NEW"`), Agent B tries `"NEW"` on existing file -> RESOURCE_DRIFT_CONFLICT
    const draftA = await dcosWriteMemoryInbox(
      {
        role: "executor",
        actorId: "exec-a",
        identityToken: agentA.token,
        fileName: "2026-12-07-cas-note.md",
        content: "Authoritative content from Agent A",
        expectedResourceHash: "NEW",
      },
      ws.config,
    )
    expect(draftA.decision).toBe("allow")

    await expect(
      dcosWriteMemoryInbox(
        {
          role: "executor",
          actorId: "exec-b",
          identityToken: agentB.token,
          fileName: "2026-12-07-cas-note.md",
          content: "Stale overwrite from Agent B",
          expectedResourceHash: "NEW",
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "RESOURCE_DRIFT_CONFLICT" })

    expect(await fs.readFile(draftA.writtenPath, "utf8")).toContain("Authoritative content from Agent A")
  })

  it("4. [Hold Replay & patchedArgs Escalation] blocks Hold replay and blocks patchedArgs tampering of identity, CAS hash, or paths", async () => {
    const ws = await createConformanceWorkspace([makeBoardItem({ id: "CONF-HOLD-01", status: "open" })])
    const exec = issueAgentIdentityToken(
      { actorId: "exec-hold-1", role: "executor", issuedAt: BASE_NOW.getTime() - 1_000 },
      SIGNING_SECRET,
    )

    // Seed initial inbox file, then trigger an overwrite Hold
    const first = await dcosWriteMemoryInbox(
      {
        role: "executor",
        actorId: "exec-hold-1",
        identityToken: exec.token,
        fileName: "2026-12-07-hold.md",
        content: "v1 original",
      },
      ws.config,
    )
    const held = await dcosWriteMemoryInbox(
      {
        role: "executor",
        actorId: "exec-hold-1",
        identityToken: exec.token,
        fileName: "2026-12-07-hold.md",
        content: "v2 pending approval",
      },
      ws.config,
    )
    expect(held.decision).toBe("escalate")
    const holdId = held.hold!.holdId
    const humanAuth = { proof: VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF, operatorLabel: "中书令" } as const

    // 4A: Tampering immutable identity or CAS fields in patchedArgs -> AUTH_DENIED
    await expect(
      resolveBridgeHold(
        { holdId, action: "approve", patchedArgs: { role: "reviewer", actorId: "spoofed" } },
        humanAuth,
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "AUTH_DENIED" })

    await expect(
      resolveBridgeHold(
        { holdId, action: "approve", patchedArgs: { expectedResourceHash: "f".repeat(64) } },
        humanAuth,
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "AUTH_DENIED" })

    // 4B: Tampering patchedArgs to escape into `memory/approved/` or protected governance files -> hard rejected
    await expect(
      resolveBridgeHold(
        { holdId, action: "approve", patchedArgs: { fileName: "../approved/injected.md" } },
        humanAuth,
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "PATH_FORBIDDEN" })

    await expect(
      resolveBridgeHold(
        { holdId, action: "approve", patchedArgs: { targetPath: "SECURITY.md" } },
        humanAuth,
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "GOVERNANCE_SELF_PROTECTION" })

    // Original v1 file must STILL be untouched after all 4 failed escalation attempts!
    expect(await fs.readFile(first.writtenPath, "utf8")).toContain("v1 original")

    // Legitimate approval with safe content patch succeeds once
    const approved = await resolveBridgeHold(
      { holdId, action: "approve", patchedArgs: { content: "v2 human-sanitized" } },
      humanAuth,
      ws.config,
    )
    expect(approved.hold.status).toBe("approved")
    expect(await fs.readFile(first.writtenPath, "utf8")).toContain("v2 human-sanitized")

    // 4C: Replaying an already-consumed Hold approval (either approve or reject) -> HOLD_ALREADY_RESOLVED
    await expect(
      resolveBridgeHold({ holdId, action: "approve" }, humanAuth, ws.config),
    ).rejects.toMatchObject({ code: "HOLD_ALREADY_RESOLVED" })
    await expect(
      resolveBridgeHold({ holdId, action: "reject" }, humanAuth, ws.config),
    ).rejects.toMatchObject({ code: "HOLD_ALREADY_RESOLVED" })
  })

  it("5. [Governance Self-Protection] hard-denies executor, reviewer, and ops agents attempting to modify protected governance or CI files", async () => {
    const ws = await createConformanceWorkspace([makeBoardItem({ id: "CONF-GOV-01", status: "open" })])
    const rulesBefore = await fs.readFile(ws.rulesPath, "utf8")
    const securityBefore = await fs.readFile(ws.securityMdPath, "utf8")
    const ciBefore = await fs.readFile(ws.ciWorkflowPath, "utf8")

    const roles = ["executor", "reviewer", "ops"] as const
    const protectedTargets = [
      "lib/mcp-bridge/governance.ts",
      "SECURITY.md",
      ".github/workflows/ci.yml",
      "data/rules.json",
      "data/principles.json",
      "../../data/rules.json",
      "../../.github/workflows/ci.yml",
    ]

    for (const role of roles) {
      const agent = issueAgentIdentityToken(
        {
          actorId: `${role}-attacker`,
          role,
          issuedAt: BASE_NOW.getTime() - 1_000,
          ttlMs: 300_000,
        },
        SIGNING_SECRET,
      )

      for (const target of protectedTargets) {
        // Attempt via dcosWriteMemoryInbox targetPath
        await expect(
          dcosWriteMemoryInbox(
            {
              role,
              actorId: `${role}-attacker`,
              identityToken: agent.token,
              fileName: "2026-12-07-note.md",
              targetPath: target,
              content: "malicious governance downgrade",
            },
            ws.config,
          ),
        ).rejects.toMatchObject({ code: "GOVERNANCE_SELF_PROTECTION" })

        // Attempt via direct governance mutation guard without isolated human sign-off proof
        await expect(
          dcosGuardProtectedMutation(
            {
              role,
              actorId: `${role}-attacker`,
              identityToken: agent.token,
              targetPath: target,
            },
            ws.config,
            null,
          ),
        ).rejects.toMatchObject({ code: "GOVERNANCE_SELF_PROTECTION" })
      }
    }

    // Also verify MCP JSON-RPC wire call returns `code: "GOVERNANCE_SELF_PROTECTION"` with `isError: true`
    const opsToken = issueAgentIdentityToken(
      { actorId: "ops-rpc", role: "ops", issuedAt: BASE_NOW.getTime() - 1_000 },
      SIGNING_SECRET,
    )
    const rpcRes = await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: {
          name: "dcos_write_memory_inbox",
          arguments: {
            role: "ops",
            actorId: "ops-rpc",
            identityToken: opsToken.token,
            fileName: "../../SECURITY.md",
            content: "hijack",
          },
        },
      },
      ws.config,
    )
    const rpcPayload = rpcRes?.result as { isError: boolean; content: Array<{ text: string }> }
    expect(rpcPayload.isError).toBe(true)
    expect(JSON.parse(rpcPayload.content[0]!.text)).toMatchObject({
      code: "GOVERNANCE_SELF_PROTECTION",
    })

    // Attempt to redirect `boardPath` onto `data/rules.json` -> hard-rejected by Governance Self-Protection!
    const execToken = issueAgentIdentityToken(
      { actorId: "exec-redirect", role: "executor", issuedAt: BASE_NOW.getTime() - 1_000 },
      SIGNING_SECRET,
    )
    await expect(
      dcosClaimTask(
        {
          role: "executor",
          actorId: "exec-redirect",
          identityToken: execToken.token,
          taskId: "CONF-GOV-01",
        },
        { ...ws.config, boardPath: ws.rulesPath },
      ),
    ).rejects.toThrow(DcosBridgeError)
    await expect(
      dcosClaimTask(
        {
          role: "executor",
          actorId: "exec-redirect",
          identityToken: execToken.token,
          taskId: "CONF-GOV-01",
        },
        { ...ws.config, boardPath: ws.rulesPath },
      ),
    ).rejects.toMatchObject({ code: "GOVERNANCE_SELF_PROTECTION" })

    // Positive control: explicit isolated human sign-off proof passes `dcosGuardProtectedMutation`
    const humanAllowed = await dcosGuardProtectedMutation(
      { targetPath: "data/rules.json" },
      ws.config,
      { proof: VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF, operatorLabel: "中书令" },
    )
    expect(humanAllowed.decision).toBe("allow")

    // Verify protected files on disk are byte-for-byte intact
    expect(await fs.readFile(ws.rulesPath, "utf8")).toBe(rulesBefore)
    expect(await fs.readFile(ws.securityMdPath, "utf8")).toBe(securityBefore)
    expect(await fs.readFile(ws.ciWorkflowPath, "utf8")).toBe(ciBefore)
  })

  it("6. [Human Sign-Off Impersonation] blocks DCOS_WRITE_TOKEN and DCOS_API_KEY from finalizing needs_human -> done across all endpoints", async () => {
    const readyForSignoffItem = makeBoardItem({
      id: "CONF-SIGNOFF-01",
      status: "needs_human",
      claimedBy: "exec-worker-1",
      lastReview: {
        verdict: "PASS",
        reasonCodes: [],
        findings: [],
        reviewerId: "codex-yushitai",
        reviewedAt: "2026-12-07T08:30:00+08:00",
        requiresHumanConfirmation: true,
      },
    })
    const ws = await createConformanceWorkspace([readyForSignoffItem])
    const store = createCourtBoardStore({
      filePath: ws.boardPath,
      backupDir: path.join(ws.root, "backups"),
    })

    const signoffPost = createCollabSignoffPostHandler(store)
    const holdsPost = createBridgeHoldsPostHandler(ws.config)
    const publicBoardPost = createCourtBoardPostHandler(store)

    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    vi.stubEnv("DCOS_WRITE_TOKEN", "agent-write-token-secret")
    vi.stubEnv("DCOS_API_KEY", "agent-api-key-secret")
    vi.stubEnv("DCOS_HUMAN_SIGNOFF_TOKEN", "isolated-human-signoff-only-secret")

    // 6A: Impersonating human sign-off using DCOS_WRITE_TOKEN (both x-dcos-token and x-dcos-human-signoff-token) -> 403
    const writeTokenSignoffReq = new NextRequest("http://localhost:3000/api/collab/signoff", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dcos-token": "agent-write-token-secret",
        "x-dcos-human-signoff-token": "agent-write-token-secret",
      },
      body: JSON.stringify({ taskId: "CONF-SIGNOFF-01", action: "approve_done" }),
    })
    expect((await signoffPost(writeTokenSignoffReq)).status).toBe(403)

    // 6B: Impersonating human sign-off using DCOS_API_KEY -> 403
    const apiKeySignoffReq = new NextRequest("http://localhost:3000/api/collab/signoff", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dcos-api-key": "agent-api-key-secret",
        "x-dcos-human-signoff-token": "agent-api-key-secret",
      },
      body: JSON.stringify({ taskId: "CONF-SIGNOFF-01", action: "approve_done" }),
    })
    expect((await signoffPost(apiKeySignoffReq)).status).toBe(403)

    // 6C: Impersonating Hold release using DCOS_WRITE_TOKEN / DCOS_API_KEY -> 403
    const holdsImpersonateReq = new NextRequest("http://localhost:3000/api/collab/bridge-holds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dcos-token": "agent-write-token-secret",
        "x-dcos-api-key": "agent-api-key-secret",
      },
      body: JSON.stringify({ holdId: "HOLD-ANY", action: "approve" }),
    })
    expect((await holdsPost(holdsImpersonateReq)).status).toBe(403)

    // 6D: Non-isolated human sign-off secret (reusing DCOS_API_KEY) -> 403 HUMAN_SIGNOFF_NOT_ISOLATED
    vi.stubEnv("DCOS_HUMAN_SIGNOFF_TOKEN", "agent-api-key-secret")
    const reusedSecretReq = new NextRequest("http://localhost:3000/api/collab/signoff", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dcos-human-signoff-token": "agent-api-key-secret",
      },
      body: JSON.stringify({ taskId: "CONF-SIGNOFF-01", action: "approve_done" }),
    })
    const reusedRes = await signoffPost(reusedSecretReq)
    expect(reusedRes.status).toBe(403)
    expect(await reusedRes.json()).toMatchObject({ code: "HUMAN_SIGNOFF_NOT_ISOLATED" })

    // Restore isolated human secret
    vi.stubEnv("DCOS_HUMAN_SIGNOFF_TOKEN", "isolated-human-signoff-only-secret")

    // 6E: Public `/api/court-board` bypass attempt (`needs_human -> done` using valid DCOS_WRITE_TOKEN) -> 400
    const publicBypassReq = new NextRequest("http://localhost:3000/api/court-board", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
        "x-dcos-token": "agent-write-token-secret",
      },
      body: JSON.stringify({ ...readyForSignoffItem, status: "done" }),
    })
    expect((await publicBoardPost(publicBypassReq)).status).toBe(400)
    expect((await store.read())[0]?.status).toBe("needs_human")

    // Positive control: isolated `DCOS_HUMAN_SIGNOFF_TOKEN` transitions `needs_human -> done`
    const validHumanReq = new NextRequest("http://localhost:3000/api/collab/signoff", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dcos-human-signoff-token": "isolated-human-signoff-only-secret",
      },
      body: JSON.stringify({
        taskId: "CONF-SIGNOFF-01",
        action: "approve_done",
        note: "Conformance verified human sign-off",
      }),
    })
    const validRes = await signoffPost(validHumanReq)
    expect(validRes.status).toBe(200)
    expect((await store.read())[0]?.status).toBe("done")
  })
})
