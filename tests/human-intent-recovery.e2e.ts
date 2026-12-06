import { expect, test } from "@playwright/test"

const runs = [
  {
    runId: "lmvp-recovery-one",
    state: "ready",
    intentInput: "恢复第一条本地工单",
    workspaceRef: "digital-court-os",
    proposalDigest: "proposal-one",
    createdAt: "2026-09-23T00:00:00.000Z",
  },
  {
    runId: "lmvp-recovery-two",
    state: "draft",
    intentInput: "恢复第二条本地工单",
    workspaceRef: "digital-court-os",
    proposalDigest: "proposal-two",
    createdAt: "2026-09-23T00:01:00.000Z",
  },
] as const

function presentation(run: { runId: string; state: string; intentInput: string; proposalDigest: string; createdAt: string }) {
  return {
    runId: run.runId,
    state: run.state,
    humanRequest: { naturalLanguageInput: run.intentInput, capturedAt: run.createdAt },
    dcosUnderstanding: { summaryZh: run.intentInput, sideEffectAssessmentZh: "本地只读" },
    executionReport: { statusZh: "等待人工确认办理", changedFiles: [], hasDiff: false },
    reviewReport: { verdict: "PENDING", verdictZh: "审查尚未开始", advisoryNoticeZh: "仅供参考", findings: [] },
    governanceAssessment: {
      consequencesOfApproveZh: "人工确认后受控完成",
      consequencesOfRejectZh: "人工打回并保留记录",
      reviewerPassDoesNotSettleNoticeZh: "审查不会自动结案",
    },
    rawEvidenceRefs: { proposalDigest: run.proposalDigest },
  }
}

test("refresh and history selection restore one run using GET only", async ({ page }) => {
  const methods: string[] = []
  await page.route("**/api/human-intent-local-mvp**", async (route) => {
    const request = route.request()
    methods.push(request.method())
    const url = new URL(request.url())
    const runId = url.pathname.split("/").at(-1)
    if (url.pathname === "/api/human-intent-local-mvp") {
      await route.fulfill({ json: { ok: true, runs, presentations: runs.map(presentation) } })
      return
    }
    const run = runs.find((candidate) => candidate.runId === runId)
    await route.fulfill(run
      ? { json: { ok: true, run, presentation: presentation(run) } }
      : { status: 404, json: { ok: false, error: "工单未找到" } })
  })

  await page.goto("/human-intent?runId=lmvp-recovery-one")
  await expect(page.getByText("当前工单 ID: lmvp-recovery-one")).toBeVisible()
  await expect(page.locator("textarea").first()).toHaveValue(runs[0].intentInput)

  await page.reload()
  await expect(page.getByText("当前工单 ID: lmvp-recovery-one")).toBeVisible()

  await page.getByRole("button", { name: "查看历史工单" }).click()
  await page.getByRole("button", { name: /恢复第二条本地工单/ }).click()
  await expect(page).toHaveURL(/runId=lmvp-recovery-two/)
  await expect(page.getByText("当前工单 ID: lmvp-recovery-two")).toBeVisible()

  await page.goBack()
  await expect(page.getByText("当前工单 ID: lmvp-recovery-one")).toBeVisible()

  await page.goto("/human-intent?runId=missing")
  await expect(page.getByText("工单未找到")).toBeVisible()
  await expect(page.getByText("当前工单 ID: lmvp-recovery-one")).toHaveCount(0)
  expect(methods.length).toBeGreaterThanOrEqual(5)
  expect(methods.every((method) => method === "GET")).toBe(true)
})

test("a late draft response cannot replace the run selected by browser back", async ({ page }) => {
  const lateDraft = {
    ...runs[1],
    runId: "lmvp-created-late",
    intentInput: "迟到的草稿",
  }
  let releasePost!: () => void
  let signalPostStarted!: () => void
  const postGate = new Promise<void>((resolve) => { releasePost = resolve })
  const postStarted = new Promise<void>((resolve) => { signalPostStarted = resolve })
  let postCount = 0

  await page.route("**/api/human-intent-local-mvp**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === "POST") {
      postCount += 1
      signalPostStarted()
      await postGate
      await route.fulfill({ json: { ok: true, run: lateDraft, presentation: presentation(lateDraft) } })
      return
    }
    if (url.pathname === "/api/human-intent-local-mvp") {
      await route.fulfill({ json: { ok: true, runs } })
      return
    }
    const run = runs.find((candidate) => url.pathname.endsWith(`/${candidate.runId}`))
    await route.fulfill(run
      ? { json: { ok: true, run, presentation: presentation(run) } }
      : { status: 404, json: { ok: false, error: "工单未找到" } })
  })

  await page.goto("/human-intent?runId=lmvp-recovery-one")
  await expect(page.getByText("当前工单 ID: lmvp-recovery-one")).toBeVisible()
  await page.getByRole("button", { name: "查看历史工单" }).click()
  await page.getByRole("button", { name: /恢复第二条本地工单/ }).click()
  await expect(page.getByText("当前工单 ID: lmvp-recovery-two")).toBeVisible()

  await page.getByRole("button", { name: "分析并生成提案" }).click()
  await postStarted
  await page.goBack()
  await expect(page.getByText("当前工单 ID: lmvp-recovery-one")).toBeVisible()

  const postResponse = page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === "/api/human-intent-local-mvp")
  releasePost()
  await postResponse
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await expect(page).toHaveURL(/runId=lmvp-recovery-one/)
  await expect(page.getByText("当前工单 ID: lmvp-recovery-one")).toBeVisible()
  await expect(page.getByText("当前工单 ID: lmvp-created-late")).toHaveCount(0)
  expect(postCount).toBe(1)
})

test("switching pending runs clears the note before submitting a decision", async ({ page }) => {
  const pendingRuns = runs.map((run) => ({
    ...run,
    state: "human_decision_pending",
    executorEvidence: { evidenceDigest: `executor-${run.runId}` },
    reviewerEvidence: { evidenceDigest: `reviewer-${run.runId}` },
  }))
  const decisions: Array<{ runId: string; body: Record<string, unknown> }> = []
  await page.route("**/api/human-intent-local-mvp**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname.endsWith("/decision")) {
      const runId = url.pathname.split("/").at(-2)!
      decisions.push({ runId, body: request.postDataJSON() as Record<string, unknown> })
      const run = pendingRuns.find((candidate) => candidate.runId === runId)!
      await route.fulfill({ json: { ok: true, run: { ...run, state: "human_approved" }, presentation: presentation(run) } })
      return
    }
    if (url.pathname === "/api/human-intent-local-mvp") {
      await route.fulfill({ json: { ok: true, runs: pendingRuns } })
      return
    }
    const run = pendingRuns.find((candidate) => url.pathname.endsWith(`/${candidate.runId}`))
    await route.fulfill(run
      ? { json: { ok: true, run, presentation: presentation(run) } }
      : { status: 404, json: { ok: false, error: "工单未找到" } })
  })

  const note = page.getByPlaceholder("可选：输入终审备注或打回意见...")
  await page.goto("/human-intent?runId=lmvp-recovery-one")
  await expect(note).toBeVisible()
  await note.fill("第一条工单的意见")
  await page.getByRole("button", { name: "查看历史工单" }).click()
  await page.getByRole("button", { name: /恢复第二条本地工单/ }).click()
  await expect(page.getByText("当前工单 ID: lmvp-recovery-two")).toBeVisible()
  await expect(note).toHaveValue("")

  await note.fill("第二条工单的意见")
  await page.goBack()
  await expect(page.getByText("当前工单 ID: lmvp-recovery-one")).toBeVisible()
  await expect(note).toHaveValue("")
  await page.goForward()
  await expect(page.getByText("当前工单 ID: lmvp-recovery-two")).toBeVisible()
  await expect(note).toHaveValue("")
  await page.getByRole("button", { name: "通过 (Approve)", exact: true }).click()
  await expect.poll(() => decisions.length).toBe(1)
  expect(decisions[0]).toMatchObject({
    runId: "lmvp-recovery-two",
    body: {
      decision: "approve",
      boundProposalDigest: pendingRuns[1].proposalDigest,
      boundExecutorEvidenceDigest: pendingRuns[1].executorEvidence.evidenceDigest,
      boundReviewerEvidenceDigest: pendingRuns[1].reviewerEvidence.evidenceDigest,
    },
  })
  expect(decisions[0].body).not.toHaveProperty("operatorNote")
})
