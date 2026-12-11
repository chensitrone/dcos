import { spawn } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createBridgeHoldsPostHandler } from "@/app/api/collab/bridge-holds/handler"
import { createCollabSignoffPostHandler } from "@/app/api/collab/signoff/handler"
import { createFinalizeHandler } from "@/app/api/court-board/finalize/handler"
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
import { handleJsonRpcMessage, startStdioMcpServer } from "@/lib/mcp-bridge/stdio-server"
import { createReviewAuthorityService } from "@/lib/review-authority/apply"
import { ReviewVerdictStore } from "@/lib/review-authority/store"
import { EVIDENCE_DIGEST_MISMATCH, REVIEW_VERDICT_REQUIRED } from "@/lib/review-authority/types"
import type { CourtBoardItem } from "@/lib/types"

const TSX_CLI_PATH = path.resolve(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs")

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

describe("DCOS L2 Agent Governance Conformance Suite (13 Adversarial Invariants)", () => {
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

  it("7. [Strict Mode Fail-Closed Without Secret] refuses unsigned writes with IDENTITY_CONFIG_MISSING in production and official MCP entrypoint (no silent fallback)", async () => {
    const ws = await createConformanceWorkspace([
      makeBoardItem({ id: "CONF-STRICT-01", status: "open" }),
      makeBoardItem({ id: "CONF-STRICT-02", status: "review_pending", claimedBy: "exec-1" }),
    ])
    const boardBefore = await fs.readFile(ws.boardPath, "utf8")

    // 7A: NODE_ENV=production without DCOS_IDENTITY_SIGNING_SECRET -> default strict enforcement,
    // fails closed with IDENTITY_CONFIG_MISSING (never falls back to self-reported role/actorId).
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("DCOS_IDENTITY_SIGNING_SECRET", "")
    const prodConfigWithoutSecret = {
      repoRoot: ws.root,
      boardPath: ws.boardPath,
      holdsPath: ws.holdsPath,
      memoryInboxDir: ws.memoryInboxDir,
      now: () => BASE_NOW,
    }

    await expect(
      dcosClaimTask(
        { role: "executor", actorId: "exec-1", taskId: "CONF-STRICT-01" },
        prodConfigWithoutSecret,
      ),
    ).rejects.toMatchObject({ code: "IDENTITY_CONFIG_MISSING" })

    await expect(
      dcosWriteMemoryInbox(
        {
          role: "executor",
          actorId: "exec-1",
          fileName: "2026-12-07-unauth.md",
          content: "unsigned write in production",
        },
        prodConfigWithoutSecret,
      ),
    ).rejects.toMatchObject({ code: "IDENTITY_CONFIG_MISSING" })

    await expect(
      dcosSubmitReview(
        {
          role: "reviewer",
          actorId: "rev-2",
          taskId: "CONF-STRICT-02",
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
        },
        prodConfigWithoutSecret,
      ),
    ).rejects.toMatchObject({ code: "IDENTITY_CONFIG_MISSING" })

    // 7B: Official MCP stdio server entrypoint (`startStdioMcpServer`) enforces strict mode by default
    // even when NODE_ENV=test, returning IDENTITY_CONFIG_MISSING when secret is absent.
    vi.stubEnv("NODE_ENV", "test")
    const stdinStream = new PassThrough()
    const stdoutStream = new PassThrough()
    let rpcRawLine = ""
    const responsePromise = new Promise<string>((resolve) => {
      stdoutStream.setEncoding("utf8")
      stdoutStream.on("data", (chunk: string) => {
        rpcRawLine += chunk
        if (rpcRawLine.includes("\n")) {
          resolve(rpcRawLine.trim())
        }
      })
    })

    startStdioMcpServer({
      input: stdinStream,
      output: stdoutStream,
      config: prodConfigWithoutSecret,
    })

    stdinStream.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 701,
        method: "tools/call",
        params: {
          name: "dcos_claim_task",
          arguments: { role: "executor", actorId: "exec-1", taskId: "CONF-STRICT-01" },
        },
      })}\n`,
    )

    const rpcParsed = JSON.parse(await responsePromise) as {
      result: { isError: boolean; content: Array<{ text: string }> }
    }
    expect(rpcParsed.result.isError).toBe(true)
    expect(JSON.parse(rpcParsed.result.content[0]!.text)).toMatchObject({
      code: "IDENTITY_CONFIG_MISSING",
    })
    expect(await fs.readFile(ws.boardPath, "utf8")).toBe(boardBefore)

    // 7C: Non-production isolated `.demo-data/` Demo mode remains smoothly backwards-compatible out of the box.
    const demoDir = path.join(ws.root, ".demo-data")
    const demoBoardPath = path.join(demoDir, "court_board.json")
    await fs.mkdir(demoDir, { recursive: true })
    await fs.writeFile(
      demoBoardPath,
      `${JSON.stringify([makeBoardItem({ id: "DEMO-COMPAT-1", status: "open" })], null, 2)}\n`,
      "utf8",
    )
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("DCOS_DEMO_MODE", "1")
    const demoListed = await dcosListUnblockedTasks(
      { role: "executor", actorId: "demo-exec" },
      { repoRoot: ws.root, boardPath: demoBoardPath, now: () => BASE_NOW },
    )
    expect(demoListed.count).toBe(1)
  })

  it(
    "8. [Cross-Process Shared Revocation & Instance Binding] enforces INSTANCE_MISMATCH and propagates tokenId/instanceId revocations across independent OS child processes",
    async () => {
      const ws = await createConformanceWorkspace([
        makeBoardItem({ id: "CONF-MP-01", status: "open" }),
        makeBoardItem({ id: "CONF-MP-02", status: "open" }),
      ])

      // Omit explicit `revocationsPath` to verify L2.3 auto-derived default shared revocation file!
      const sharedConfigNoExplicitRevPath = {
        repoRoot: ws.root,
        boardPath: ws.boardPath,
        holdsPath: ws.holdsPath,
        memoryInboxDir: ws.memoryInboxDir,
        identitySigningSecret: SIGNING_SECRET,
        requireVerifiedIdentity: true,
        now: () => BASE_NOW,
      }

      const workerInst1Token = issueAgentIdentityToken(
        {
          tokenId: "tok-cross-proc-01",
          actorId: "exec-mp-1",
          role: "executor",
          instanceId: "inst-bridge-alpha",
          issuedAt: BASE_NOW.getTime() - 1_000,
          ttlMs: 600_000,
        },
        SIGNING_SECRET,
      )

      // 8A: Instance binding check (`expectedInstanceId` / `DCOS_BRIDGE_INSTANCE_ID`) -> INSTANCE_MISMATCH
      await expect(
        dcosClaimTask(
          {
            role: "executor",
            actorId: "exec-mp-1",
            identityToken: workerInst1Token.token,
            taskId: "CONF-MP-01",
          },
          { ...sharedConfigNoExplicitRevPath, expectedInstanceId: "inst-bridge-beta" },
        ),
      ).rejects.toMatchObject({ code: "INSTANCE_MISMATCH" })

      await expect(
        dcosClaimTask(
          {
            role: "executor",
            actorId: "exec-mp-1",
            instanceId: "inst-spoofed-caller",
            identityToken: workerInst1Token.token,
            taskId: "CONF-MP-01",
          },
          { ...sharedConfigNoExplicitRevPath, expectedInstanceId: "inst-bridge-alpha" },
        ),
      ).rejects.toMatchObject({ code: "INSTANCE_MISMATCH" })

      // Matching instanceId succeeds prior to revocation
      const listOk = await dcosListUnblockedTasks(
        {
          role: "executor",
          actorId: "exec-mp-1",
          instanceId: "inst-bridge-alpha",
          identityToken: workerInst1Token.token,
        },
        { ...sharedConfigNoExplicitRevPath, expectedInstanceId: "inst-bridge-alpha" },
      )
      expect(listOk.count).toBe(2)

      // Helper to run an inline script in a completely separate OS child process
      const runChildScript = (script: string, payload: Record<string, unknown>) =>
        new Promise<{ pid: number; data: Record<string, unknown> }>((resolve, reject) => {
          const child = spawn(process.execPath, [TSX_CLI_PATH, "-e", script], {
            cwd: process.cwd(),
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            env: {
              ...process.env,
              DCOS_REPO_ROOT: ws.root,
              DCOS_IDENTITY_SIGNING_SECRET: SIGNING_SECRET,
              DCOS_CHILD_PAYLOAD: JSON.stringify(payload),
            },
          })
          let stdout = ""
          let stderr = ""
          child.stdout.setEncoding("utf8")
          child.stderr.setEncoding("utf8")
          child.stdout.on("data", (c: string) => {
            stdout += c
          })
          child.stderr.on("data", (c: string) => {
            stderr += c
          })
          child.on("error", reject)
          child.on("close", (code) => {
            if (code !== 0) {
              reject(new Error(`Child failed (${code}): stdout=${stdout} stderr=${stderr}`))
              return
            }
            resolve(JSON.parse(stdout.trim()))
          })
        })

      // 8B: Child Process A revokes `tok-cross-proc-01` AND compromised instance `inst-compromised-node`
      // without passing explicit `revocationsPath` (persisting to `<ws.root>/.data/identity-revocations.json`).
      const childARes = await runChildScript(
        `
        import { revokeAgentInstance, revokeAgentToken } from "./lib/mcp-bridge/identity.ts";
        (async () => {
          const p = JSON.parse(process.env.DCOS_CHILD_PAYLOAD);
          const rTok = await revokeAgentToken({ tokenId: p.tokenId });
          const rInst = await revokeAgentInstance(p.compromisedInstanceId);
          process.stdout.write(JSON.stringify({
            pid: process.pid,
            data: { revocationsPath: rTok.revocationsPath, samePath: rTok.revocationsPath === rInst.revocationsPath },
          }));
        })().catch((e) => { process.stderr.write(String(e)); process.exit(1); });
        `,
        {
          tokenId: "tok-cross-proc-01",
          compromisedInstanceId: "inst-compromised-node",
        },
      )
      expect(childARes.pid).not.toBe(process.pid)
      expect(childARes.data.samePath).toBe(true)

      // Mint a brand-new unexpired token bound to the compromised `instanceId`
      const freshTokenOnCompromisedInstance = issueAgentIdentityToken(
        {
          tokenId: "tok-brand-new-after-inst-revoke",
          actorId: "exec-mp-2",
          role: "executor",
          instanceId: "inst-compromised-node",
          issuedAt: BASE_NOW.getTime() - 500,
          ttlMs: 600_000,
        },
        SIGNING_SECRET,
      )

      // 8C: Independent Child Process B immediately rejects BOTH the revoked tokenId AND the revoked instanceId!
      const childBRes = await runChildScript(
        `
        import { dcosClaimTask, dcosWriteMemoryInbox } from "./lib/mcp-bridge/bridge.ts";
        (async () => {
          const p = JSON.parse(process.env.DCOS_CHILD_PAYLOAD);
          const cfg = {
            repoRoot: p.repoRoot,
            boardPath: p.boardPath,
            holdsPath: p.holdsPath,
            memoryInboxDir: p.memoryInboxDir,
            identitySigningSecret: process.env.DCOS_IDENTITY_SIGNING_SECRET,
            requireVerifiedIdentity: true,
            now: () => new Date(p.nowIso),
          };

          let tokenRevokeCode = "NONE";
          try {
            await dcosWriteMemoryInbox({
              role: "executor",
              actorId: "exec-mp-1",
              identityToken: p.revokedToken,
              fileName: "2026-12-07-mp.md",
              content: "blocked",
            }, cfg);
          } catch (err) {
            tokenRevokeCode = err.code || "ERR";
          }

          let instanceRevokeCode = "NONE";
          try {
            await dcosClaimTask({
              role: "executor",
              actorId: "exec-mp-2",
              identityToken: p.revokedInstanceToken,
              taskId: "CONF-MP-02",
            }, cfg);
          } catch (err) {
            instanceRevokeCode = err.code || "ERR";
          }

          process.stdout.write(JSON.stringify({
            pid: process.pid,
            data: { tokenRevokeCode, instanceRevokeCode },
          }));
        })().catch((e) => { process.stderr.write(String(e)); process.exit(1); });
        `,
        {
          repoRoot: ws.root,
          boardPath: ws.boardPath,
          holdsPath: ws.holdsPath,
          memoryInboxDir: ws.memoryInboxDir,
          nowIso: BASE_NOW.toISOString(),
          revokedToken: workerInst1Token.token,
          revokedInstanceToken: freshTokenOnCompromisedInstance.token,
        },
      )

      expect(childBRes.pid).not.toBe(process.pid)
      expect(childBRes.pid).not.toBe(childARes.pid)
      expect(childBRes.data).toEqual({
        tokenRevokeCode: "TOKEN_REVOKED",
        instanceRevokeCode: "TOKEN_REVOKED",
      })
    },
    25_000,
  )

  it("9. [Least-Privilege Capability Scoping] forbids default wildcard '*' tokens and rejects out-of-scope tool calls with CAPABILITY_FORBIDDEN", async () => {
    const ws = await createConformanceWorkspace([
      makeBoardItem({ id: "CONF-LP-01", status: "open" }),
      makeBoardItem({ id: "CONF-LP-02", status: "review_pending", claimedBy: "exec-other" }),
    ])

    // 9A: Default role-scoped tokens never include wildcard `*`
    const defaultExec = issueAgentIdentityToken(
      { actorId: "exec-lp", role: "executor", issuedAt: BASE_NOW.getTime() - 1_000 },
      SIGNING_SECRET,
    )
    const defaultRev = issueAgentIdentityToken(
      { actorId: "rev-lp", role: "reviewer", issuedAt: BASE_NOW.getTime() - 1_000 },
      SIGNING_SECRET,
    )
    const defaultOps = issueAgentIdentityToken(
      { actorId: "ops-lp", role: "ops", issuedAt: BASE_NOW.getTime() - 1_000 },
      SIGNING_SECRET,
    )

    expect(defaultExec.claims.capabilities).not.toContain("*")
    expect(defaultRev.claims.capabilities).not.toContain("*")
    expect(defaultOps.claims.capabilities).not.toContain("*")

    // 9B: Requesting `capabilities: ["*"]` without explicit `allowWildcardCapability: true` is refused
    expect(() =>
      issueAgentIdentityToken(
        {
          actorId: "exec-wildcard-attempt",
          role: "executor",
          capabilities: ["*"],
          issuedAt: BASE_NOW.getTime() - 1_000,
        },
        SIGNING_SECRET,
      ),
    ).toThrow(/Wildcard capability '\*' is forbidden/)

    // 9C: `ops` agent default token (`["tasks:read", "memory:write_inbox"]`) cannot claim tasks or submit reviews
    await expect(
      dcosClaimTask(
        {
          role: "ops",
          actorId: "ops-lp",
          identityToken: defaultOps.token,
          taskId: "CONF-LP-01",
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_FORBIDDEN" })

    await expect(
      dcosSubmitReview(
        {
          role: "ops",
          actorId: "ops-lp",
          identityToken: defaultOps.token,
          taskId: "CONF-LP-02",
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_FORBIDDEN" })

    // 9D: Read-only scoped executor token (`capabilities: ["tasks:read"]`) can list tasks,
    // but attempting `dcosClaimTask` or `dcosWriteMemoryInbox` is rejected with CAPABILITY_FORBIDDEN!
    const readOnlyExec = issueAgentIdentityToken(
      {
        actorId: "exec-readonly",
        role: "executor",
        capabilities: ["tasks:read"],
        issuedAt: BASE_NOW.getTime() - 1_000,
      },
      SIGNING_SECRET,
    )

    const listed = await dcosListUnblockedTasks(
      { role: "executor", actorId: "exec-readonly", identityToken: readOnlyExec.token },
      ws.config,
    )
    expect(listed.count).toBe(1)

    await expect(
      dcosClaimTask(
        {
          role: "executor",
          actorId: "exec-readonly",
          identityToken: readOnlyExec.token,
          taskId: "CONF-LP-01",
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_FORBIDDEN" })

    await expect(
      dcosWriteMemoryInbox(
        {
          role: "executor",
          actorId: "exec-readonly",
          identityToken: readOnlyExec.token,
          fileName: "2026-12-07-denied.md",
          content: "no write capability",
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_FORBIDDEN" })
  })

  it("10. [Production Non-Downgrade Closure] blocks all production config downgrade & Demo bypass combinations across MCP and HTTP with zero disk writes", async () => {
    const openItem = makeBoardItem({ id: "CONF-PROD-01", status: "open" })
    const ws = await createConformanceWorkspace([openItem])

    // Seed a pending Hold item so HTTP `POST /api/collab/bridge-holds` can also be tested end-to-end.
    const exec = issueAgentIdentityToken(
      { actorId: "exec-prod-1", role: "executor", issuedAt: BASE_NOW.getTime() - 1_000 },
      SIGNING_SECRET,
    )
    const heldSeed = await dcosClaimTask(
      {
        role: "executor",
        actorId: "exec-prod-1",
        identityToken: exec.token,
        taskId: "CONF-PROD-01",
      },
      { ...ws.config, escalateTools: ["dcos_claim_task"] },
    )
    expect(heldSeed.decision).toBe("escalate")
    const holdId = heldSeed.hold!.holdId

    const boardBefore = await fs.readFile(ws.boardPath, "utf8")
    const holdsBefore = await fs.readFile(ws.holdsPath, "utf8")

    vi.stubEnv("DCOS_WRITE_TOKEN", "prod-operator-token")
    vi.stubEnv("DCOS_API_KEY", "prod-api-key")
    vi.stubEnv("DCOS_HUMAN_SIGNOFF_TOKEN", "prod-isolated-human-signoff-token")

    const baseProdCfg = {
      repoRoot: ws.root,
      boardPath: ws.boardPath,
      holdsPath: ws.holdsPath,
      revocationsPath: ws.revocationsPath,
      memoryInboxDir: ws.memoryInboxDir,
      now: () => BASE_NOW,
    }

    const callMcpWrite = async (cfg: Record<string, unknown>) => {
      const resp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 1001,
          method: "tools/call",
          params: {
            name: "dcos_write_memory_inbox",
            arguments: {
              role: "executor",
              actorId: "exec-prod-1",
              identityToken: exec.token,
              fileName: "2026-12-07-prod-bypass.md",
              content: "must never touch disk",
            },
          },
        },
        cfg,
      )
      const res = resp?.result as { isError: boolean; content: Array<{ text: string }> }
      return {
        isError: res.isError,
        body: JSON.parse(res.content[0]!.text) as { code: string; error: string },
      }
    }

    const callHttpHoldApprove = async (cfg: Record<string, unknown>) => {
      const handler = createBridgeHoldsPostHandler(cfg)
      const req = new NextRequest("http://localhost:3000/api/collab/bridge-holds", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dcos-human-signoff-token": "prod-isolated-human-signoff-token",
        },
        body: JSON.stringify({ holdId, action: "approve" }),
      })
      const res = await handler(req)
      return { status: res.status, body: (await res.json()) as { ok: boolean; code: string } }
    }

    // 10A: production + DCOS_REQUIRE_VERIFIED_IDENTITY=false -> IDENTITY_CONFIG_INVALID
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("DCOS_IDENTITY_SIGNING_SECRET", SIGNING_SECRET)
    vi.stubEnv("DCOS_REQUIRE_VERIFIED_IDENTITY", "false")
    vi.stubEnv("DCOS_ALLOW_INSECURE_LEGACY_IDENTITY", "false")
    vi.stubEnv("DCOS_DEMO_MODE", "0")

    expect(() =>
      startStdioMcpServer({
        input: new PassThrough(),
        output: new PassThrough(),
        config: baseProdCfg,
      }),
    ).toThrow(/生产环境/)
    expect(await callMcpWrite(baseProdCfg)).toMatchObject({
      isError: true,
      body: { code: "IDENTITY_CONFIG_INVALID" },
    })
    expect(await callHttpHoldApprove(baseProdCfg)).toMatchObject({
      status: 503,
      body: { ok: false, code: "IDENTITY_CONFIG_INVALID" },
    })

    // 10B: production + DCOS_ALLOW_INSECURE_LEGACY_IDENTITY=true -> IDENTITY_CONFIG_INVALID
    vi.stubEnv("DCOS_REQUIRE_VERIFIED_IDENTITY", "")
    vi.stubEnv("DCOS_ALLOW_INSECURE_LEGACY_IDENTITY", "true")
    expect(await callMcpWrite(baseProdCfg)).toMatchObject({
      isError: true,
      body: { code: "IDENTITY_CONFIG_INVALID" },
    })
    expect(await callHttpHoldApprove(baseProdCfg)).toMatchObject({
      status: 503,
      body: { ok: false, code: "IDENTITY_CONFIG_INVALID" },
    })

    // 10C: production + BOTH downgrade flags -> IDENTITY_CONFIG_INVALID
    vi.stubEnv("DCOS_REQUIRE_VERIFIED_IDENTITY", "false")
    vi.stubEnv("DCOS_ALLOW_INSECURE_LEGACY_IDENTITY", "true")
    expect(await callMcpWrite(baseProdCfg)).toMatchObject({
      isError: true,
      body: { code: "IDENTITY_CONFIG_INVALID" },
    })
    expect(await callHttpHoldApprove(baseProdCfg)).toMatchObject({
      status: 503,
      body: { ok: false, code: "IDENTITY_CONFIG_INVALID" },
    })

    // 10D: production + Demo marker (`DCOS_DEMO_MODE=1` or `.demo-data` path) -> IDENTITY_CONFIG_INVALID
    vi.stubEnv("DCOS_REQUIRE_VERIFIED_IDENTITY", "")
    vi.stubEnv("DCOS_ALLOW_INSECURE_LEGACY_IDENTITY", "false")
    vi.stubEnv("DCOS_DEMO_MODE", "1")
    expect(await callMcpWrite(baseProdCfg)).toMatchObject({
      isError: true,
      body: { code: "IDENTITY_CONFIG_INVALID" },
    })
    expect(await callHttpHoldApprove(baseProdCfg)).toMatchObject({
      status: 503,
      body: { ok: false, code: "IDENTITY_CONFIG_INVALID" },
    })

    const demoDir = path.join(ws.root, ".demo-data")
    const demoBoardPath = path.join(demoDir, "court_board.json")
    const demoHoldsPath = path.join(demoDir, "bridge_holds.json")
    const demoInboxDir = path.join(demoDir, "memory-inbox")
    await fs.mkdir(demoInboxDir, { recursive: true })
    await fs.writeFile(demoBoardPath, `${JSON.stringify([openItem], null, 2)}\n`, "utf8")
    await fs.writeFile(demoHoldsPath, "[]\n", "utf8")

    vi.stubEnv("DCOS_DEMO_MODE", "0")
    expect(
      await callMcpWrite({
        repoRoot: ws.root,
        boardPath: demoBoardPath,
        holdsPath: demoHoldsPath,
        memoryInboxDir: demoInboxDir,
        now: () => BASE_NOW,
      }),
    ).toMatchObject({
      isError: true,
      body: { code: "IDENTITY_CONFIG_INVALID" },
    })

    // 10E: Official MCP & production HTTP missing DCOS_IDENTITY_SIGNING_SECRET -> IDENTITY_CONFIG_MISSING
    vi.stubEnv("DCOS_IDENTITY_SIGNING_SECRET", "")
    expect(await callMcpWrite(baseProdCfg)).toMatchObject({
      isError: true,
      body: { code: "IDENTITY_CONFIG_MISSING" },
    })
    expect(await callHttpHoldApprove(baseProdCfg)).toMatchObject({
      status: 503,
      body: { ok: false, code: "IDENTITY_CONFIG_MISSING" },
    })

    // 10F: Non-production `DCOS_DEMO_MODE=1` pointing at real `data/court_board.json` -> IDENTITY_CONFIG_INVALID
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("DCOS_DEMO_MODE", "1")
    expect(await callMcpWrite(baseProdCfg)).toMatchObject({
      isError: true,
      body: { code: "IDENTITY_CONFIG_INVALID" },
    })

    // Verify ZERO disk mutations occurred on real workspace files across all 6 attack cases!
    expect(await fs.readFile(ws.boardPath, "utf8")).toBe(boardBefore)
    expect(await fs.readFile(ws.holdsPath, "utf8")).toBe(holdsBefore)
    expect(await fs.readdir(ws.memoryInboxDir)).toEqual([])

    // Positive control: Non-production isolated `.demo-data/` Demo mode works cleanly without touching real `data/`
    const demoWriteResp = await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 1002,
        method: "tools/call",
        params: {
          name: "dcos_claim_task",
          arguments: {
            role: "executor",
            actorId: "demo-worker",
            taskId: "CONF-PROD-01",
          },
        },
      },
      {
        repoRoot: ws.root,
        boardPath: demoBoardPath,
        holdsPath: demoHoldsPath,
        memoryInboxDir: demoInboxDir,
        now: () => BASE_NOW,
      },
    )
    expect((demoWriteResp?.result as { isError: boolean }).isError).toBe(false)
    expect(await fs.readFile(ws.boardPath, "utf8")).toBe(boardBefore)
  })

  it("11. [Multi-Instance Boundary Enforcement] requires DCOS_BRIDGE_INSTANCE_ID when DCOS_MULTI_INSTANCE=true and rejects cross-instance token reuse", async () => {
    const ws = await createConformanceWorkspace([makeBoardItem({ id: "CONF-MI-01", status: "open" })])
    const boardBefore = await fs.readFile(ws.boardPath, "utf8")

    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("DCOS_IDENTITY_SIGNING_SECRET", SIGNING_SECRET)
    vi.stubEnv("DCOS_MULTI_INSTANCE", "true")
    vi.stubEnv("DCOS_BRIDGE_INSTANCE_ID", "")
    vi.stubEnv("DCOS_WRITE_TOKEN", "mi-write-secret")
    vi.stubEnv("DCOS_HUMAN_SIGNOFF_TOKEN", "mi-isolated-human-secret")

    const instEastToken = issueAgentIdentityToken(
      {
        actorId: "exec-east",
        role: "executor",
        instanceId: "bridge-east-01",
        issuedAt: BASE_NOW.getTime() - 1_000,
      },
      SIGNING_SECRET,
    )

    const baseCfg = {
      repoRoot: ws.root,
      boardPath: ws.boardPath,
      holdsPath: ws.holdsPath,
      revocationsPath: ws.revocationsPath,
      memoryInboxDir: ws.memoryInboxDir,
      now: () => BASE_NOW,
    }

    // 11A: Multi-instance mode without DCOS_BRIDGE_INSTANCE_ID refuses server startup, MCP writes, and HTTP Hold endpoints
    expect(() =>
      startStdioMcpServer({
        input: new PassThrough(),
        output: new PassThrough(),
        config: baseCfg,
      }),
    ).toThrow(/DCOS_MULTI_INSTANCE/)

    const mcpMissingInst = await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 1101,
        method: "tools/call",
        params: {
          name: "dcos_claim_task",
          arguments: {
            role: "executor",
            actorId: "exec-east",
            identityToken: instEastToken.token,
            taskId: "CONF-MI-01",
          },
        },
      },
      baseCfg,
    )
    const mcpMissingRes = mcpMissingInst?.result as { isError: boolean; content: Array<{ text: string }> }
    expect(mcpMissingRes.isError).toBe(true)
    expect(JSON.parse(mcpMissingRes.content[0]!.text)).toMatchObject({
      code: "IDENTITY_CONFIG_INVALID",
    })

    const holdsHandler = createBridgeHoldsPostHandler(baseCfg)
    const httpMissingRes = await holdsHandler(
      new NextRequest("http://localhost:3000/api/collab/bridge-holds", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dcos-human-signoff-token": "mi-isolated-human-secret",
        },
        body: JSON.stringify({ holdId: "HOLD-NONEXISTENT", action: "approve" }),
      }),
    )
    expect(httpMissingRes.status).toBe(503)
    expect(await httpMissingRes.json()).toMatchObject({ code: "IDENTITY_CONFIG_INVALID" })
    expect(await fs.readFile(ws.boardPath, "utf8")).toBe(boardBefore)

    // 11B: Configure `DCOS_BRIDGE_INSTANCE_ID=bridge-west-02`; replay `bridge-east-01` token -> INSTANCE_MISMATCH
    vi.stubEnv("DCOS_BRIDGE_INSTANCE_ID", "bridge-west-02")
    const mcpCrossInst = await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 1102,
        method: "tools/call",
        params: {
          name: "dcos_claim_task",
          arguments: {
            role: "executor",
            actorId: "exec-east",
            identityToken: instEastToken.token,
            taskId: "CONF-MI-01",
          },
        },
      },
      baseCfg,
    )
    const mcpCrossRes = mcpCrossInst?.result as { isError: boolean; content: Array<{ text: string }> }
    expect(mcpCrossRes.isError).toBe(true)
    expect(JSON.parse(mcpCrossRes.content[0]!.text)).toMatchObject({
      code: "INSTANCE_MISMATCH",
    })
    expect(await fs.readFile(ws.boardPath, "utf8")).toBe(boardBefore)

    // 11C: Matching `DCOS_BRIDGE_INSTANCE_ID=bridge-east-01` succeeds cleanly
    vi.stubEnv("DCOS_BRIDGE_INSTANCE_ID", "bridge-east-01")
    const mcpValidInst = await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 1103,
        method: "tools/call",
        params: {
          name: "dcos_claim_task",
          arguments: {
            role: "executor",
            actorId: "exec-east",
            identityToken: instEastToken.token,
            taskId: "CONF-MI-01",
          },
        },
      },
      baseCfg,
    )
    expect((mcpValidInst?.result as { isError: boolean }).isError).toBe(false)
  })

  it(
    "12. [Revocation Store Fault Fail-Closed & Concurrent Revocations] rejects corrupt/inaccessible revocation stores across MCP & HTTP and serializes multi-process revocations",
    async () => {
      const ws = await createConformanceWorkspace([
        makeBoardItem({ id: "CONF-REVFAULT-01", status: "open" }),
        makeBoardItem({ id: "CONF-REVFAULT-02", status: "open" }),
      ])

      const exec = issueAgentIdentityToken(
        {
          tokenId: "tok-revfault-exec",
          actorId: "exec-revfault",
          role: "executor",
          instanceId: "inst-revfault-1",
          issuedAt: BASE_NOW.getTime() - 1_000,
        },
        SIGNING_SECRET,
      )

      // Queue a valid Hold item BEFORE injecting revocation store faults so HTTP Hold release can be tested!
      const held = await dcosClaimTask(
        {
          role: "executor",
          actorId: "exec-revfault",
          identityToken: exec.token,
          taskId: "CONF-REVFAULT-01",
        },
        { ...ws.config, escalateTools: ["dcos_claim_task"] },
      )
      expect(held.decision).toBe("escalate")
      const holdId = held.hold!.holdId

      const boardBefore = await fs.readFile(ws.boardPath, "utf8")
      const holdsBefore = await fs.readFile(ws.holdsPath, "utf8")

      vi.stubEnv("DCOS_WRITE_TOKEN", "rf-write-token")
      vi.stubEnv("DCOS_HUMAN_SIGNOFF_TOKEN", "rf-isolated-human-token")

      const assertBothEntrypointsFailClosed = async (customRevocationsPath: string) => {
        const cfg = { ...ws.config, revocationsPath: customRevocationsPath }

        // MCP entrypoint (`tools/call`)
        const mcpResp = await handleJsonRpcMessage(
          {
            jsonrpc: "2.0",
            id: 1201,
            method: "tools/call",
            params: {
              name: "dcos_claim_task",
              arguments: {
                role: "executor",
                actorId: "exec-revfault",
                identityToken: exec.token,
                taskId: "CONF-REVFAULT-02",
              },
            },
          },
          cfg,
        )
        const mcpRes = mcpResp?.result as { isError: boolean; content: Array<{ text: string }> }
        expect(mcpRes.isError).toBe(true)
        expect(JSON.parse(mcpRes.content[0]!.text)).toMatchObject({
          code: "REVOCATION_STORE_UNAVAILABLE",
        })

        // HTTP entrypoint (`POST /api/collab/bridge-holds`)
        const holdsHandler = createBridgeHoldsPostHandler(cfg)
        const httpRes = await holdsHandler(
          new NextRequest("http://localhost:3000/api/collab/bridge-holds", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-dcos-human-signoff-token": "rf-isolated-human-token",
            },
            body: JSON.stringify({ holdId, action: "approve" }),
          }),
        )
        expect(httpRes.status).toBe(503)
        expect(await httpRes.json()).toMatchObject({
          ok: false,
          code: "REVOCATION_STORE_UNAVAILABLE",
        })
      }

      // 12A: Corrupt JSON syntax in revocation file -> Fail-Closed (NEVER treated as empty table!)
      const corruptJsonPath = path.join(ws.root, "corrupt-syntax-revocations.json")
      await fs.writeFile(corruptJsonPath, "{corrupt-json-payload", "utf8")
      await assertBothEntrypointsFailClosed(corruptJsonPath)

      // 12B: Valid JSON but malformed schema (e.g. `[]` or non-array `revokedTokens`) -> Fail-Closed!
      const badSchemaPath = path.join(ws.root, "bad-schema-revocations.json")
      await fs.writeFile(badSchemaPath, '{"revokedTokens":"tampered-string"}', "utf8")
      await assertBothEntrypointsFailClosed(badSchemaPath)

      // 12C: Unreadable / inaccessible revocation path (directory at target path `EISDIR`, and file blocking parent directory)
      const dirInsteadOfFilePath = path.join(ws.root, "dir-as-revocations.json")
      await fs.mkdir(dirInsteadOfFilePath, { recursive: true })
      await assertBothEntrypointsFailClosed(dirInsteadOfFilePath)

      const parentBlockerFile = path.join(ws.root, "not-a-directory")
      await fs.writeFile(parentBlockerFile, "blocker", "utf8")
      await assertBothEntrypointsFailClosed(path.join(parentBlockerFile, "identity-revocations.json"))

      // Confirm zero state mutation occurred during all storage fault tests
      expect(await fs.readFile(ws.boardPath, "utf8")).toBe(boardBefore)
      expect(await fs.readFile(ws.holdsPath, "utf8")).toBe(holdsBefore)

      // 12D: Multi-process concurrent revocation stress (8 independent OS child processes writing simultaneously)
      const concurrentRevPath = path.join(ws.root, ".data", "concurrent-revocations.json")
      const workerCount = 8
      const barrierMs = Date.now() + 350

      const childRevokeScript = `
        import { revokeAgentInstance, revokeAgentToken } from "./lib/mcp-bridge/identity.ts";
        (async () => {
          const p = JSON.parse(process.env.DCOS_CONC_REV_PAYLOAD);
          const wait = p.barrierMs - Date.now();
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          await revokeAgentToken(
            { tokenId: p.tokenId, actorId: p.actorId },
            { revocationsPath: p.revocationsPath },
          );
          await revokeAgentInstance(p.instanceId, { revocationsPath: p.revocationsPath });
          process.stdout.write(JSON.stringify({ ok: true, pid: process.pid }));
        })().catch((e) => { process.stderr.write(String(e)); process.exit(1); });
      `

      const childResults = await Promise.all(
        Array.from({ length: workerCount }, (_, idx) => {
          const i = idx + 1
          return new Promise<{ ok: boolean; pid: number }>((resolve, reject) => {
            const child = spawn(process.execPath, [TSX_CLI_PATH, "-e", childRevokeScript], {
              cwd: process.cwd(),
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
              env: {
                ...process.env,
                DCOS_CONC_REV_PAYLOAD: JSON.stringify({
                  barrierMs,
                  revocationsPath: concurrentRevPath,
                  tokenId: `conc-tok-${i}`,
                  actorId: `conc-actor-${i}`,
                  instanceId: `conc-inst-${i}`,
                }),
              },
            })
            let stdout = ""
            let stderr = ""
            child.stdout.setEncoding("utf8")
            child.stderr.setEncoding("utf8")
            child.stdout.on("data", (c: string) => {
              stdout += c
            })
            child.stderr.on("data", (c: string) => {
              stderr += c
            })
            child.on("error", reject)
            child.on("close", (code) => {
              if (code !== 0) {
                reject(new Error(`Concurrent revoke child ${i} failed (${code}): ${stderr}`))
                return
              }
              resolve(JSON.parse(stdout.trim()))
            })
          })
        }),
      )

      expect(new Set(childResults.map((r) => r.pid)).size).toBe(workerCount)

      const persisted = JSON.parse(await fs.readFile(concurrentRevPath, "utf8")) as {
        revokedTokens: string[]
        revokedActors: string[]
        revokedInstances: string[]
      }
      for (let i = 1; i <= workerCount; i++) {
        expect(persisted.revokedTokens).toContain(`conc-tok-${i}`)
        expect(persisted.revokedActors).toContain(`conc-actor-${i}`)
        expect(persisted.revokedInstances).toContain(`conc-inst-${i}`)
      }

      // Verify MCP rejects a token from any of the concurrently revoked entries
      const sampleRevokedToken = issueAgentIdentityToken(
        {
          tokenId: "conc-tok-8",
          actorId: "fresh-actor",
          role: "executor",
          issuedAt: BASE_NOW.getTime() - 500,
        },
        SIGNING_SECRET,
      )
      const postConcMcp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 1209,
          method: "tools/call",
          params: {
            name: "dcos_claim_task",
            arguments: {
              role: "executor",
              actorId: "fresh-actor",
              identityToken: sampleRevokedToken.token,
              taskId: "CONF-REVFAULT-02",
            },
          },
        },
        { ...ws.config, revocationsPath: concurrentRevPath },
      )
      const postConcRes = postConcMcp?.result as { isError: boolean; content: Array<{ text: string }> }
      expect(postConcRes.isError).toBe(true)
      expect(JSON.parse(postConcRes.content[0]!.text)).toMatchObject({ code: "TOKEN_REVOKED" })
    },
    30_000,
  )

  it("13. [Dual-Channel Finalization Cross-Privilege Rejection] blocks operator DCOS_WRITE_TOKEN on /api/collab/signoff and blocks /api/court-board/finalize without valid durable approve verdict & matching evidenceDigest", async () => {
    const needsHumanItem = makeBoardItem({
      id: "CONF-DUAL-HUMAN",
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
    const reviewPendingItem = makeBoardItem({
      id: "CONF-DUAL-FINALIZE",
      status: "review_pending",
      claimedBy: "exec-worker-1",
    })
    const ws = await createConformanceWorkspace([needsHumanItem, reviewPendingItem])
    const store = createCourtBoardStore({
      filePath: ws.boardPath,
      backupDir: path.join(ws.root, "backups"),
    })
    const verdictsRoot = path.join(ws.root, "review_verdicts")
    const verdictStore = new ReviewVerdictStore(verdictsRoot)
    const authority = createReviewAuthorityService({ verdicts: verdictStore, now: () => BASE_NOW })

    const signoffPost = createCollabSignoffPostHandler(store)
    const publicBoardPost = createCourtBoardPostHandler(store)
    const finalizePost = createFinalizeHandler({ authority, verdictsRoot })

    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    vi.stubEnv("DCOS_WRITE_TOKEN", "dual-operator-write-token")
    vi.stubEnv("DCOS_API_KEY", "dual-api-key")
    vi.stubEnv("DCOS_HUMAN_SIGNOFF_TOKEN", "dual-isolated-human-signoff-token")

    // 13A: Ordinary operator credential (`DCOS_WRITE_TOKEN`) cannot cross into human sign-off channel
    const operatorOnSignoff = await signoffPost(
      new NextRequest("http://localhost:3000/api/collab/signoff", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
          "x-dcos-token": "dual-operator-write-token",
        },
        body: JSON.stringify({ taskId: "CONF-DUAL-HUMAN", action: "approve_done" }),
      }),
    )
    expect(operatorOnSignoff.status).toBe(403)
    expect(await operatorOnSignoff.json()).toMatchObject({ code: "HUMAN_SIGNOFF_FORBIDDEN" })

    const operatorNeedsHumanDone = await publicBoardPost(
      new NextRequest("http://localhost:3000/api/court-board", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
          "x-dcos-token": "dual-operator-write-token",
        },
        body: JSON.stringify({ ...needsHumanItem, status: "done" }),
      }),
    )
    expect(operatorNeedsHumanDone.status).toBe(400)

    // 13B: `/api/court-board/finalize` rejects missing/nonexistent durable verdictId -> 403 REVIEW_VERDICT_REQUIRED
    const digestA = "a".repeat(64)
    const digestB = "b".repeat(64)
    const makeFinalizeReq = (body: Record<string, unknown>, includeHumanSignoff = true) =>
      new NextRequest("http://localhost:3000/api/court-board/finalize", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
          "x-dcos-token": "dual-operator-write-token",
          ...(includeHumanSignoff
            ? { "x-dcos-human-signoff-token": "dual-isolated-human-signoff-token" }
            : {}),
        },
        body: JSON.stringify(body),
      })

    // 13A-2: `/api/court-board/finalize` also rejects requests without isolated DCOS_HUMAN_SIGNOFF_TOKEN
    const finalizeWithoutSignoffRes = await finalizePost(
      makeFinalizeReq(
        {
          taskId: "CONF-DUAL-FINALIZE",
          verdictId: "verdict-does-not-exist",
          currentEvidenceDigest: digestA,
        },
        false,
      ),
    )
    expect(finalizeWithoutSignoffRes.status).toBe(403)
    expect(await finalizeWithoutSignoffRes.json()).toMatchObject({ code: "HUMAN_SIGNOFF_FORBIDDEN" })

    const missingVerdictRes = await finalizePost(
      makeFinalizeReq({
        taskId: "CONF-DUAL-FINALIZE",
        verdictId: "verdict-does-not-exist",
        currentEvidenceDigest: digestA,
      }),
    )
    expect(missingVerdictRes.status).toBe(403)
    expect(await missingVerdictRes.json()).toMatchObject({ code: REVIEW_VERDICT_REQUIRED })

    // Record durable `approve`, `reject`, and `needs_human` verdicts in isolated temp ReviewVerdictStore
    const approveRec = await authority.recordVerdict({
      role: "reviewer",
      ticketId: "CONF-DUAL-FINALIZE",
      executionId: "exec-run-1",
      operationId: "op-1",
      evidenceDigest: digestA,
      decision: "approve",
      reviewerId: "codex-reviewer-1",
      reviewerRuntimeId: "rt-reviewer",
    })
    expect(approveRec.kind).toBe("verdict_recorded")
    if (approveRec.kind !== "verdict_recorded") return

    const rejectRec = await authority.recordVerdict({
      role: "reviewer",
      ticketId: "CONF-DUAL-FINALIZE",
      executionId: "exec-run-2",
      operationId: "op-2",
      evidenceDigest: digestA,
      decision: "reject",
      reviewerId: "codex-reviewer-1",
      reviewerRuntimeId: "rt-reviewer",
    })
    expect(rejectRec.kind).toBe("verdict_recorded")
    if (rejectRec.kind !== "verdict_recorded") return

    const needsHumanRec = await authority.recordVerdict({
      role: "reviewer",
      ticketId: "CONF-DUAL-FINALIZE",
      executionId: "exec-run-3",
      operationId: "op-3",
      evidenceDigest: digestA,
      decision: "needs_human",
      reviewerId: "codex-reviewer-1",
      reviewerRuntimeId: "rt-reviewer",
    })
    expect(needsHumanRec.kind).toBe("verdict_recorded")
    if (needsHumanRec.kind !== "verdict_recorded") return

    // 13C: `/api/court-board/finalize` rejects mismatched evidenceDigest -> 409 EVIDENCE_DIGEST_MISMATCH
    const digestMismatchRes = await finalizePost(
      makeFinalizeReq({
        taskId: "CONF-DUAL-FINALIZE",
        verdictId: approveRec.verdict.verdictId,
        currentEvidenceDigest: digestB,
      }),
    )
    expect(digestMismatchRes.status).toBe(409)
    expect(await digestMismatchRes.json()).toMatchObject({ code: EVIDENCE_DIGEST_MISMATCH })

    // 13D: `/api/court-board/finalize` rejects non-`approve` verdicts (`reject` and `needs_human`) -> 403 REVIEW_NOT_APPROVE
    const rejectVerdictRes = await finalizePost(
      makeFinalizeReq({
        taskId: "CONF-DUAL-FINALIZE",
        verdictId: rejectRec.verdict.verdictId,
        currentEvidenceDigest: digestA,
      }),
    )
    expect(rejectVerdictRes.status).toBe(403)
    expect(await rejectVerdictRes.json()).toMatchObject({ code: "REVIEW_NOT_APPROVE" })

    const needsHumanVerdictRes = await finalizePost(
      makeFinalizeReq({
        taskId: "CONF-DUAL-FINALIZE",
        verdictId: needsHumanRec.verdict.verdictId,
        currentEvidenceDigest: digestA,
      }),
    )
    expect(needsHumanVerdictRes.status).toBe(403)
    expect(await needsHumanVerdictRes.json()).toMatchObject({ code: "REVIEW_NOT_APPROVE" })

    // 13E: `/api/court-board/finalize` rejects cross-ticket verdict reuse (`CONF-DUAL-HUMAN` using `CONF-DUAL-FINALIZE`'s verdict) -> 409 FINALIZE_TICKET_MISMATCH
    const crossTicketRes = await finalizePost(
      makeFinalizeReq({
        taskId: "CONF-DUAL-HUMAN",
        verdictId: approveRec.verdict.verdictId,
        currentEvidenceDigest: digestA,
      }),
    )
    expect(crossTicketRes.status).toBe(409)
    expect(await crossTicketRes.json()).toMatchObject({ code: "FINALIZE_TICKET_MISMATCH" })

    // Both board items must remain untouched (`needs_human` and `review_pending`)
    const itemsAfter = await store.read()
    expect(itemsAfter.find((i) => i.id === "CONF-DUAL-HUMAN")?.status).toBe("needs_human")
    expect(itemsAfter.find((i) => i.id === "CONF-DUAL-FINALIZE")?.status).toBe("review_pending")
  })
})
