import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createCollabAgentsGetHandler, createCollabAgentsPostHandler } from "@/app/api/collab/agents/handler"
import { listRegisteredAgents, registerAgent } from "@/lib/agent-hub"
import { generateAgentConfigYaml, generateMcpConfigJson } from "@/lib/agent-hub-config"

const tempDirs: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  }
})

describe("Agent Hub registry, config generation, auth, and isolation", () => {
  it("lists 4 built-in agents, registers custom agents in isolated path, and generates valid JSON/YAML configs", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dcos-agent-hub-"))
    tempDirs.push(dir)
    const agentsPath = path.join(dir, "agents.json")

    const initial = await listRegisteredAgents({ agentsPath })
    expect(initial.map((a) => a.id)).toEqual([
      "gemini-lead",
      "antigravity-worker",
      "codex-reviewer",
      "hermes-ops",
    ])

    const created = await registerAgent(
      {
        id: "claude-reviewer-01",
        name: "Claude 独立审校",
        role: "reviewer",
        forceHold: true,
        description: "只读审校并强制挂起高危写操作",
      },
      { agentsPath },
    )
    expect(created.agent.pinnedRole).toBe("yushitai")
    expect(created.agent.pinnedActorId).toBe("claude-reviewer-01")
    expect(created.agent.forceHold).toBe(true)
    expect(created.agents).toHaveLength(5)

    // Duplicate ID is rejected with 409
    await expect(
      registerAgent({ id: "claude-reviewer-01", name: "重复", role: "reviewer" }, { agentsPath }),
    ).rejects.toMatchObject({ code: "AGENT_ALREADY_EXISTS", status: 409 })

    // Generated mcp_config.json is valid JSON with pinned env and escalate policy
    const mcpJson = JSON.parse(generateMcpConfigJson(created.agent)) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>
    }
    const serverCfg = mcpJson.mcpServers["dcos-claude-reviewer-01"]
    expect(serverCfg?.command).toBe("npx")
    expect(serverCfg?.env.DCOS_BRIDGE_PINNED_ROLE).toBe("yushitai")
    expect(serverCfg?.env.DCOS_BRIDGE_PINNED_ACTOR_ID).toBe("claude-reviewer-01")
    expect(serverCfg?.env.DCOS_BRIDGE_ESCALATE_TOOLS).toBe("*")

    // Generated config.yaml includes pinned env & force_hold_on_write
    const yaml = generateAgentConfigYaml(created.agent)
    expect(yaml).toContain("DCOS_BRIDGE_PINNED_ROLE: yushitai")
    expect(yaml).toContain("DCOS_BRIDGE_PINNED_ACTOR_ID: claude-reviewer-01")
    expect(yaml).toContain("force_hold_on_write: true")

    // Real data/agents.json must not be created
    await expect(fs.access(path.resolve(process.cwd(), "data", "agents.json"))).rejects.toThrow()
  })

  it("enforces read and write auth on /api/collab/agents", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "test-agent-hub-write-token")
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dcos-agent-hub-api-"))
    tempDirs.push(dir)
    const agentsPath = path.join(dir, "agents.json")

    const getHandler = createCollabAgentsGetHandler({ agentsPath })
    const postHandler = createCollabAgentsPostHandler({ agentsPath })

    // Unauthenticated GET & POST fail closed with 401
    expect((await getHandler(new NextRequest("http://localhost:3000/api/collab/agents"))).status).toBe(401)
    expect(
      (
        await postHandler(
          new NextRequest("http://localhost:3000/api/collab/agents", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Unauth Agent", role: "executor" }),
          }),
        )
      ).status,
    ).toBe(401)

    // Authenticated POST succeeds with 201 and GET returns the persisted agent
    const postRes = await postHandler(
      new NextRequest("http://localhost:3000/api/collab/agents", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dcos-token": "test-agent-hub-write-token",
        },
        body: JSON.stringify({
          id: "ops-runner-01",
          name: "Ops Runner",
          role: "ops",
          forceHold: true,
        }),
      }),
    )
    expect(postRes.status).toBe(201)

    const getRes = await getHandler(
      new NextRequest("http://localhost:3000/api/collab/agents", {
        headers: { "x-dcos-token": "test-agent-hub-write-token" },
      }),
    )
    expect(getRes.status).toBe(200)
    const getJson = (await getRes.json()) as { ok: boolean; agents: Array<{ id: string }> }
    expect(getJson.agents.some((a) => a.id === "ops-runner-01")).toBe(true)
  })
})
