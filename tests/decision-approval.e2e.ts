import { createHash } from "node:crypto"
import { expect, test, type Page } from "@playwright/test"
import { decisionProposalContent } from "../lib/court-board-decision-contract"
import type { CourtBoardItem } from "../lib/types"

const operatorToken = "e2e-synthetic-write-token-7f3c9a1b"

async function fixture(page: Page, stale = false, initialStatus = "needs_human", staleQueue = false, invalidRecord?: "digest" | "null") {
  let item: Record<string, unknown> = {
    id: "DECISION-UI-1", threadId: "THREAD-UI-1", type: "question", projectId: "digital-court-os", project: "DCOS",
    status: initialStatus, title: "浏览器裁定测试提案", body: "仅修改说明", fromOfficialId: "workshop", toOfficialId: "secretariat",
    createdAt: "2026-10-09T12:00:00+08:00", updatedAt: "2026-10-09T12:00:00+08:00", comments: [],
  }
  if (invalidRecord) item = { ...item, status: "done", decisionApproval: invalidRecord === "null" ? null : {
    schemaVersion: 1, verdict: "approved", authority: "authenticated_operator", decidedAt: item.updatedAt,
    sourceUpdatedAt: item.updatedAt, proposalDigest: "0".repeat(64), rationale: "旧记录", idempotencyKey: "UI-OLD-1",
  } }
  const decisionRequests: Record<string, unknown>[] = []
  const genericWrites: Record<string, unknown>[] = []
  await page.context().addCookies([{ name: "dcos_write_token", value: operatorToken, url: "http://localhost:3100" }])
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url())
    if (url.pathname === "/api/court-board") {
      if (route.request().method() === "POST") {
        const request = route.request().postDataJSON() as Record<string, unknown>
        genericWrites.push(request)
        expect(request).toMatchObject({
          expectedUpdatedAt: item.updatedAt,
          expectedProposalDigest: createHash("sha256").update(decisionProposalContent(item as unknown as CourtBoardItem)).digest("hex"),
        })
        if (staleQueue) {
          item = { ...item, body: "服务端提案已更新", updatedAt: "2026-10-09T12:00:20+08:00" }
          return route.fulfill({ status: 409, json: { error: "提案内容已变化，请刷新后重新提交朱批。" } })
        }
        item = { ...item, status: "needs_human", updatedAt: "2026-10-09T12:00:30+08:00" }
      }
      return route.fulfill({ json: { items: [item] } })
    }
    if (url.pathname === "/api/court-board/decision-approval") {
      const request = route.request().postDataJSON() as Record<string, unknown>
      decisionRequests.push(request)
      if (!request.confirm) return route.fulfill({ json: { ok: true, preview: true, changed: false, item } })
      if (stale) return route.fulfill({ status: 409, json: { error: "提案内容已变化，请刷新并重新预览。" } })
      const decidedAt = "2026-10-09T12:01:00+08:00"
      item = { ...item, status: "done", updatedAt: decidedAt, decisionApproval: {
        schemaVersion: 1, verdict: request.verdict === "approve" ? "approved" : "rejected",
        authority: "authenticated_operator", decidedAt, sourceUpdatedAt: request.expectedUpdatedAt,
        proposalDigest: request.proposalDigest, rationale: request.rationale, idempotencyKey: request.idempotencyKey,
      } }
      return route.fulfill({ json: { ok: true, preview: false, changed: true, item } })
    }
    return route.fulfill({ json: { queue: null, registry: null, projection: null, workflow: null } })
  })
  await page.goto("/court-board")
  await expect(page.getByText("浏览器裁定测试提案", { exact: true }).first()).toBeVisible()
  return { decisionRequests, genericWrites }
}

test("preview/cancel/confirm creates one decision record and refreshes without generic writes", async ({ page }) => {
  const requests = await fixture(page)
  await page.getByLabel("决策裁定理由").fill("同意文档范围")
  await page.getByRole("button", { name: "预览批准", exact: true }).click()
  await expect(page.getByRole("button", { name: "确认裁定", exact: true })).toBeVisible()
  expect(requests.decisionRequests).toHaveLength(1)
  expect(requests.decisionRequests[0]).toMatchObject({ confirm: false, verdict: "approve" })
  await page.getByRole("button", { name: "取消", exact: true }).click()
  expect(requests.decisionRequests).toHaveLength(1)
  await page.getByRole("button", { name: "预览批准", exact: true }).click()
  await page.getByRole("button", { name: "确认裁定", exact: true }).click()
  await expect(page.getByText("裁定记录：批准。", { exact: false })).toBeVisible()
  await expect(page.getByText("已裁定", { exact: true }).first()).toBeVisible()
  await expect(page.getByText("裁定记录待核验", { exact: true })).toHaveCount(0)
  expect(requests.decisionRequests.map(request => request.confirm)).toEqual([false, false, true])
  expect(requests.decisionRequests[2]).toEqual({ ...requests.decisionRequests[1], confirm: true })
  expect(requests.genericWrites).toHaveLength(0)
  await expect(page.getByRole("button", { name: "确认裁定", exact: true })).toHaveCount(0)
})

test("stale confirmation remains visible as an error without claiming approval", async ({ page }) => {
  const requests = await fixture(page, true)
  await page.getByLabel("决策裁定理由").fill("同意")
  await page.getByRole("button", { name: "预览批准", exact: true }).click()
  await page.getByRole("button", { name: "确认裁定", exact: true }).click()
  await expect(page.getByRole("alert").filter({ hasText: "提案内容已变化" })).toBeVisible()
  await expect(page.getByText("裁定记录：批准。", { exact: false })).toHaveCount(0)
  expect(requests.genericWrites).toHaveLength(0)
})

test("queueing precedes rejection and never creates an execution task", async ({ page }) => {
  const requests = await fixture(page, false, "open")
  await page.getByRole("button", { name: "提交朱批", exact: true }).click()
  await page.getByLabel("决策裁定理由").fill("范围需要调整")
  await page.getByRole("button", { name: "预览驳回", exact: true }).click()
  await page.getByRole("button", { name: "确认裁定", exact: true }).click()
  await expect(page.getByText("裁定记录：驳回。", { exact: false })).toBeVisible()
  expect(requests.genericWrites).toHaveLength(1)
  expect(requests.genericWrites[0]).toMatchObject({
    id: "DECISION-UI-1", type: "question", status: "needs_human", expectedUpdatedAt: "2026-10-09T12:00:00+08:00",
  })
  expect(requests.genericWrites[0].expectedProposalDigest).toMatch(/^[a-f0-9]{64}$/)
  expect(requests.decisionRequests[0].expectedUpdatedAt).toBe("2026-10-09T12:00:30+08:00")
  expect(requests.decisionRequests.map(request => request.verdict)).toEqual(["reject", "reject"])
})

test("an old page cannot queue changed server content or proceed to approval", async ({ page }) => {
  const requests = await fixture(page, false, "open", true)
  await page.getByRole("button", { name: "提交朱批", exact: true }).click()
  await expect(page.getByRole("alert").filter({ hasText: "提案内容已变化" })).toBeVisible()
  await expect(page.getByRole("button", { name: "提交朱批", exact: true })).toBeVisible()
  await expect(page.getByLabel("决策裁定理由")).toHaveCount(0)
  await expect(page.getByText("裁定记录：批准。", { exact: false })).toHaveCount(0)
  expect(requests.genericWrites).toHaveLength(1)
  expect(requests.decisionRequests).toHaveLength(0)
})

test("a mismatched decision record shows invalid evidence and offers no new verdict", async ({ page }) => {
  const requests = await fixture(page, false, "needs_human", false, "digest")
  await expect(page.getByRole("alert").filter({ hasText: "裁定记录已失效" })).toBeVisible()
  await expect(page.getByText("裁定记录失效", { exact: true }).first()).toBeVisible()
  await expect(page.getByText("已裁定", { exact: true })).toHaveCount(0)
  await expect(page.getByText("裁定记录：批准。", { exact: false })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "预览批准", exact: true })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "确认裁定", exact: true })).toHaveCount(0)
  expect(requests.genericWrites).toHaveLength(0)
  expect(requests.decisionRequests).toHaveLength(0)
})

test("a null decision record remains invalid and cannot reopen verdict controls", async ({ page }) => {
  const requests = await fixture(page, false, "open", false, "null")
  await expect(page.getByRole("alert").filter({ hasText: "裁定记录已失效" })).toBeVisible()
  await expect(page.getByText("裁定记录失效", { exact: true }).first()).toBeVisible()
  await expect(page.getByText("已裁定", { exact: true })).toHaveCount(0)
  await expect(page.getByText("已交付", { exact: true })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "提交朱批", exact: true })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "预览批准", exact: true })).toHaveCount(0)
  expect(requests.genericWrites).toHaveLength(0)
  expect(requests.decisionRequests).toHaveLength(0)
})
