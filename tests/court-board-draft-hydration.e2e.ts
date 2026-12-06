import { expect, test } from "@playwright/test"
import type { CourtBoardItem } from "../lib/types"

const operatorToken = "e2e-synthetic-write-token-7f3c9a1b"
const browserGenerationTime = "2031-01-02T03:04:05.000Z"
const refreshedGenerationTime = "2031-01-02T03:05:06.000Z"

test("the SSR draft hydrates with its server timestamp and refreshes with the new board snapshot", async ({ page }) => {
  const pageErrors: string[] = []
  const hydrationErrors: string[] = []
  const unexpectedWrites: string[] = []
  page.on("pageerror", error => pageErrors.push(error.message))
  page.on("console", message => {
    if (message.type() === "error" && /hydrat|server rendered|didn't match/i.test(message.text())) {
      hydrationErrors.push(message.text())
    }
  })

  // A deliberately different browser clock makes an independently generated
  // client timestamp fail reliably instead of depending on a millisecond race.
  await page.clock.setFixedTime(browserGenerationTime)
  await page.context().addCookies([{ name: "dcos_write_token", value: operatorToken, url: "http://localhost:3100" }])
  let releaseInitialRead!: () => void
  const initialReadGate = new Promise<void>(resolve => { releaseInitialRead = resolve })
  let markInitialReadRequested!: () => void
  const initialReadRequested = new Promise<void>(resolve => { markInitialReadRequested = resolve })
  let initialBoardReads = 0
  let refreshedBoardReads = 0
  let refreshRequested = false
  const item: CourtBoardItem = {
    id: "DRAFT-HYDRATION-1", threadId: "THREAD-DRAFT-HYDRATION-1", type: "task", projectId: "digital-court-os", project: "DCOS",
    status: "open", title: "草稿水合测试快照", body: "只读合成快照", fromOfficialId: "workshop", toOfficialId: "secretariat",
    createdAt: "2026-10-09T12:00:00+08:00", updatedAt: "2026-10-09T12:00:00+08:00", comments: [],
  }
  await page.route("**/api/**", async route => {
    if (route.request().method() !== "GET") {
      unexpectedWrites.push(`${route.request().method()} ${route.request().url()}`)
      return route.fulfill({ status: 403, json: { error: "This fixture permits reads only." } })
    }
    const url = new URL(route.request().url())
    if (url.pathname === "/api/court-board") {
      // Dev StrictMode can replay the initial effect. Gate every initial read,
      // and capture the snapshot phase before awaiting instead of inferring it
      // from a shared counter that another request can change.
      const isRefresh = refreshRequested
      if (isRefresh) {
        refreshedBoardReads += 1
      } else {
        initialBoardReads += 1
        markInitialReadRequested()
        await initialReadGate
      }
      return route.fulfill({ json: { items: [{ ...item, title: isRefresh ? "刷新后的草稿快照" : item.title }] } })
    }
    return route.fulfill({ status: 503, json: { error: "Auxiliary projection unavailable in this read-only fixture." } })
  })

  try {
    const response = await page.goto("/court-board")
    expect(response?.status()).toBe(200)
    const serverHtml = await response!.text()
    const serverGenerationTime = serverHtml.match(/生成时间：(\d{4}-\d{2}-\d{2}T[^<\s]+Z)/)?.[1]
    expect(serverGenerationTime).toBeTruthy()
    expect(serverGenerationTime).not.toBe(browserGenerationTime)
    await initialReadRequested
    const draft = page.locator("pre").filter({ hasText: "# 议事厅起居注草稿" })
    await expect(draft).toContainText(`生成时间：${serverGenerationTime}`)
    expect((await draft.textContent())?.match(/生成时间：/g)).toHaveLength(2)
    expect(pageErrors).toEqual([])
    expect(hydrationErrors).toEqual([])

    releaseInitialRead()
    await expect(draft).toContainText(item.title)
    await expect(draft).toContainText(`生成时间：${browserGenerationTime}`)
    await page.clock.setFixedTime(refreshedGenerationTime)
    refreshRequested = true
    await page.getByRole("button", { name: "刷新看板", exact: true }).click()
    await expect(draft).toContainText("刷新后的草稿快照")
    await expect(draft).toContainText(`生成时间：${refreshedGenerationTime}`)
    expect((await draft.textContent())?.match(new RegExp(refreshedGenerationTime.replaceAll(".", "\\."), "g"))).toHaveLength(2)
    expect(pageErrors).toEqual([])
    expect(hydrationErrors).toEqual([])
    expect(unexpectedWrites).toEqual([])
    expect(initialBoardReads).toBeGreaterThanOrEqual(1)
    expect(refreshedBoardReads).toBe(1)
  } finally {
    releaseInitialRead()
  }
})
