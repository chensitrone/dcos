import { afterEach, describe, expect, it, vi } from "vitest"
import { DefaultAgentDockTransport } from "@/lib/human-intent-local-mvp/agentdock-adapter"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("AgentDock health is not execution authority", () => {
  it("reads healthz without redirects or caching and never fabricates runtime identity", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ ok: true, version: "0.8.2" }))
    vi.stubGlobal("fetch", fetchMock)
    const result = await new DefaultAgentDockTransport().preflight()
    expect(String(fetchMock.mock.calls[0][0])).toBe("http://127.0.0.1:8765/healthz")
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "error", cache: "no-store" })
    expect(result.ready).toBe(false)
    expect(result.identity).toBeUndefined()
    expect(result.reasonZh).toContain("0.8.2 在线")
    expect(result.reasonZh).toContain("接入尚未完成")
  })

  it.each([null, [], {}, { ok: false, version: "0.8.2" }, { ok: true }, { ok: true, version: "<invalid>" }])(
    "rejects malformed or unhealthy payload %j", async payload => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(payload)))
      const result = await new DefaultAgentDockTransport().preflight()
      expect(result.ready).toBe(false)
      expect(result.identity).toBeUndefined()
      expect(result.reasonZh).not.toContain(" 在线")
    },
  )

  it("reports HTTP failure separately", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })))
    expect((await new DefaultAgentDockTransport().preflight()).reasonZh).toContain("HTTP 503")
  })

  it("handles invalid JSON without exposing response text", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("private response")))
    const result = await new DefaultAgentDockTransport().preflight()
    expect(result.ready).toBe(false)
    expect(result.reasonZh).not.toContain("private response")
  })

  it("times out a stalled body and releases the timer", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("fetch", vi.fn(async (_url: URL, init: RequestInit) => ({
      ok: true,
      json: () => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
      }),
    })))
    const pending = new DefaultAgentDockTransport({ timeoutMs: 50 }).preflight()
    await vi.advanceTimersByTimeAsync(51)
    expect((await pending).reasonZh).toContain("超时")
    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not contact a non-loopback endpoint", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    expect((await new DefaultAgentDockTransport({ endpoint: "http://example.com" }).preflight()).ready).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
