import { afterEach, describe, expect, it, vi } from "vitest"
import { isValidElement } from "react"

vi.mock("server-only", () => ({}))

const mocks = vi.hoisted(() => ({
  cookies: vi.fn(),
  headers: vi.fn(),
  readCourtBoardItems: vi.fn(),
  buildCollabBoardSnapshot: vi.fn(),
}))

vi.mock("next/headers", () => ({ cookies: mocks.cookies, headers: mocks.headers }))
vi.mock("@/lib/court-board-store", () => ({ readCourtBoardItems: mocks.readCourtBoardItems }))
vi.mock("@/lib/collab-board", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/collab-board")>()
  return {
    ...actual,
    buildCollabBoardSnapshot: mocks.buildCollabBoardSnapshot,
  }
})

import CollabBoardPage from "@/app/collab/page"
import CourtBoardPage from "@/app/court-board/page"
import TasksPage from "@/app/tasks/page"
import { isDirectLoopbackReadHeader } from "@/lib/dcos-operator-auth"

const token = "fixture-page-operator"
const privateItem = { id: "PRIVATE-BOARD-ITEM", linkedTaskId: "TASK-1" }

function setCookie(value?: string) {
  mocks.cookies.mockResolvedValue({ get: () => (value === undefined ? undefined : { value }) })
}

function setHeaders(map: Record<string, string> = {}) {
  const normalized = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]))
  mocks.headers.mockResolvedValue({
    get: (name: string) => normalized[name.toLowerCase()] ?? null,
  })
}

function findElementProps(node: unknown, key: string): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementProps(child, key)
      if (found) return found
    }
    return undefined
  }
  if (!isValidElement(node)) return undefined
  const props = node.props as Record<string, unknown>
  return Object.hasOwn(props, key) ? props : findElementProps(props.children, key)
}

function hasComponent(node: unknown, componentName: string): boolean {
  if (Array.isArray(node)) return node.some((child) => hasComponent(child, componentName))
  if (!isValidElement(node)) return false
  const type = node.type
  if (typeof type === "function" && type.name === componentName) return true
  return hasComponent((node.props as Record<string, unknown>).children, componentName)
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe("server-rendered Board & Collab read auth hardening", () => {
  it("rejects spoofed Host: localhost when server is not bound to loopback or remote IP is non-loopback", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", token)
    vi.stubEnv("HOSTNAME", "0.0.0.0")
    mocks.readCourtBoardItems.mockResolvedValue([privateItem])
    mocks.buildCollabBoardSnapshot.mockResolvedValue({ inbox: { totalCount: 0 } })

    // 1. Direct remote connection spoofing Host: localhost:3000 (and even X-Real-IP: 127.0.0.1) on 0.0.0.0 bind
    setHeaders({ host: "localhost:3000", "x-real-ip": "127.0.0.1" })
    for (const cookieValue of [undefined, "wrong"]) {
      setCookie(cookieValue)
      const board = await CourtBoardPage({ searchParams: Promise.resolve({ taskId: "TASK-1" }) })
      const tasks = await TasksPage({ searchParams: Promise.resolve({ taskId: "TASK-1" }) })
      const collab = await CollabBoardPage()
      expect(mocks.readCourtBoardItems).not.toHaveBeenCalled()
      expect(mocks.buildCollabBoardSnapshot).not.toHaveBeenCalled()
      expect(findElementProps(board, "initialItems")).toBeUndefined()
      expect(findElementProps(collab, "initialSnapshot")).toBeUndefined()
      expect(findElementProps(tasks, "initialCourtBoardItems")?.initialCourtBoardItems).toEqual([])
      expect(findElementProps(board, "href")?.href).toBe("/remote-access")
      expect(hasComponent(collab, "CollabRemoteLoginPrompt")).toBe(true)
    }

    // 2. Non-loopback socket remoteAddress with spoofed Host: localhost is always rejected even on loopback HOSTNAME
    vi.stubEnv("HOSTNAME", "127.0.0.1")
    const fakeHeaderReader = {
      get: (name: string) => (name.toLowerCase() === "host" ? "localhost:3000" : null),
    }
    expect(isDirectLoopbackReadHeader(fakeHeaderReader, { remoteAddress: "192.168.1.50" })).toBe(false)
    expect(isDirectLoopbackReadHeader(fakeHeaderReader, { remoteAddress: "127.0.0.1" })).toBe(true)

    // 3. Non-loopback x-real-ip is rejected even when HOSTNAME=127.0.0.1
    const proxiedRealIpReader = {
      get: (name: string) => {
        if (name.toLowerCase() === "host") return "localhost:3000"
        if (name.toLowerCase() === "x-real-ip") return "100.64.0.9"
        return null
      },
    }
    expect(isDirectLoopbackReadHeader(proxiedRealIpReader)).toBe(false)
  })

  it("allows read-only access when server is explicitly bound to loopback (HOSTNAME=127.0.0.1) without proxy headers", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", token)
    vi.stubEnv("HOSTNAME", "127.0.0.1")
    setCookie(undefined)
    setHeaders({ host: "localhost:3000" })
    mocks.readCourtBoardItems.mockResolvedValue([privateItem])
    mocks.buildCollabBoardSnapshot.mockResolvedValue({ inbox: { totalCount: 0 } })

    const board = await CourtBoardPage({ searchParams: Promise.resolve({ taskId: "TASK-1" }) })
    const tasks = await TasksPage({ searchParams: Promise.resolve({ taskId: "TASK-1" }) })
    const collab = await CollabBoardPage()
    expect(mocks.readCourtBoardItems).toHaveBeenCalledTimes(2)
    expect(mocks.buildCollabBoardSnapshot).toHaveBeenCalledOnce()
    expect(findElementProps(board, "initialItems")?.initialItems).toEqual([privateItem])
    expect(findElementProps(tasks, "initialCourtBoardItems")?.initialCourtBoardItems).toEqual([privateItem])
    expect(findElementProps(collab, "initialSnapshot")).toBeDefined()
  })

  it("tolerates Next-injected loopback x-forwarded-* chain but rejects non-loopback hops", async () => {
    // Next 16 dev/prod 服务器对每个请求自动注入 x-forwarded-for/host/proto（实测基线即为回环值）。
    const reader = (headers: Record<string, string>) => ({
      get: (name: string) => {
        const key = name.toLowerCase()
        return key in headers ? headers[key] : null
      },
    })

    const nextInjected = reader({
      host: "127.0.0.1:3000",
      "x-forwarded-for": "127.0.0.1",
      "x-forwarded-host": "127.0.0.1:3000",
      "x-forwarded-proto": "http",
    })
    vi.stubEnv("HOSTNAME", "127.0.0.1")
    expect(isDirectLoopbackReadHeader(nextInjected)).toBe(true)

    // 绑定回环但转发链里出现非回环跳点：拒绝（隧道/反向代理把真实公网 IP 写进 XFF 即命中这里）
    expect(
      isDirectLoopbackReadHeader(reader({ host: "127.0.0.1:3000", "x-forwarded-for": "9.9.9.9" })),
    ).toBe(false)
    expect(
      isDirectLoopbackReadHeader(
        reader({ host: "127.0.0.1:3000", "x-forwarded-for": "127.0.0.1, 203.0.113.7" }),
      ),
    ).toBe(false)
    // 转发 Host 既非回环也不等于 Host：拒绝
    expect(
      isDirectLoopbackReadHeader(
        reader({ host: "127.0.0.1:3000", "x-forwarded-host": "evil.example" }),
      ),
    ).toBe(false)
    // 云 / 隧道专用头仍然一律拒绝
    expect(
      isDirectLoopbackReadHeader(reader({ host: "127.0.0.1:3000", "cf-connecting-ip": "203.0.113.7" })),
    ).toBe(false)
    expect(
      isDirectLoopbackReadHeader(reader({ host: "127.0.0.1:3000", forwarded: "for=203.0.113.7" })),
    ).toBe(false)

    // 同样的回环转发链，但服务并非仅绑定回环 → 仍然拒绝
    vi.stubEnv("HOSTNAME", "0.0.0.0")
    expect(isDirectLoopbackReadHeader(nextInjected)).toBe(false)
  })

  it("preserves Board & Collab data for an authenticated remote browser page", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", token)
    vi.stubEnv("HOSTNAME", "0.0.0.0")
    setCookie(token)
    setHeaders({ host: "dcos.tailnet.ts.net", "x-forwarded-for": "100.64.0.8" })
    mocks.readCourtBoardItems.mockResolvedValue([privateItem])
    mocks.buildCollabBoardSnapshot.mockResolvedValue({ inbox: { totalCount: 0 } })

    const board = await CourtBoardPage({ searchParams: Promise.resolve({ taskId: "TASK-1" }) })
    const tasks = await TasksPage({ searchParams: Promise.resolve({ taskId: "TASK-1" }) })
    const collab = await CollabBoardPage()
    expect(mocks.readCourtBoardItems).toHaveBeenCalledTimes(2)
    expect(mocks.buildCollabBoardSnapshot).toHaveBeenCalledOnce()
    expect(findElementProps(board, "initialItems")?.initialItems).toEqual([privateItem])
    expect(findElementProps(tasks, "initialCourtBoardItems")?.initialCourtBoardItems).toEqual([privateItem])
    expect(findElementProps(collab, "initialSnapshot")).toBeDefined()
  })

  it("blocks unauthenticated remote access to /human-intent without probing AgentDock or exposing local projects", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", token)
    vi.stubEnv("HOSTNAME", "0.0.0.0")
    setCookie(undefined)
    setHeaders({ host: "localhost:3000" })

    const { default: HumanIntentPage } = await import("@/app/human-intent/page")
    const page = await HumanIntentPage()
    expect(findElementProps(page, "projects")).toBeUndefined()
    expect(findElementProps(page, "href")?.href).toBe("/remote-access")
  })
})
