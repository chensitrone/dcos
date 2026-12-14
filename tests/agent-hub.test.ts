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
    expect(initial.map((a) => [a.id, a.harnessMode])).toEqual([
      ["gemini-lead", "thin"],
      ["antigravity-worker", "thin"],
      ["codex-reviewer", "guided"],
      ["hermes-ops", "guided"],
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
    expect(created.agent.harnessMode).toBe("guided")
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
    expect(serverCfg?.env.DCOS_HARNESS_MODE).toBe("guided")
    expect(serverCfg?.env.DCOS_BRIDGE_ESCALATE_TOOLS).toBe("*")

    // Generated config.yaml includes pinned env, harness block & force_hold_on_write
    const yaml = generateAgentConfigYaml(created.agent)
    expect(yaml).toContain("DCOS_BRIDGE_PINNED_ROLE: yushitai")
    expect(yaml).toContain("DCOS_BRIDGE_PINNED_ACTOR_ID: claude-reviewer-01")
    expect(yaml).toContain("DCOS_HARNESS_MODE: guided")
    expect(yaml).toContain("mode: guided")
    expect(yaml).toContain("context_mode: inline")
    expect(yaml).toContain("plan_gate: required")
    expect(yaml).toContain("strict_schema_guidance: true")
    expect(yaml).toContain("force_hold_on_write: true")
    expect(yaml).toContain("require_cas_resource_hash: true")

    // Thin harness mode exports file_index without weakening governance gates
    const thinAgent = await registerAgent(
      {
        id: "flagship-thin-01",
        name: "Flagship Thin Executor",
        role: "executor",
        harnessMode: "thin",
        forceHold: true,
      },
      { agentsPath },
    )
    expect(thinAgent.agent.harnessMode).toBe("thin")
    const thinJson = JSON.parse(generateMcpConfigJson(thinAgent.agent)) as {
      mcpServers: Record<string, { env: Record<string, string> }>
    }
    expect(thinJson.mcpServers["dcos-flagship-thin-01"]?.env.DCOS_HARNESS_MODE).toBe("thin")
    expect(thinJson.mcpServers["dcos-flagship-thin-01"]?.env.DCOS_BRIDGE_ESCALATE_TOOLS).toBe("*")
    const thinYaml = generateAgentConfigYaml(thinAgent.agent)
    expect(thinYaml).toContain("mode: thin")
    expect(thinYaml).toContain("context_mode: file_index")
    expect(thinYaml).toContain("plan_gate: optional")
    expect(thinYaml).toContain("strict_schema_guidance: false")
    expect(thinYaml).toContain("force_hold_on_write: true")
    expect(thinYaml).toContain("require_cas_resource_hash: true")

    // Invalid harnessMode fails closed with 400
    await expect(
      registerAgent({ id: "bad-mode-01", name: "Bad Mode", role: "executor", harnessMode: "unrestricted" }, { agentsPath }),
    ).rejects.toMatchObject({ code: "INVALID_HARNESS_MODE", status: 400 })

    // Legacy agents.json entries without harnessMode fall back to guided
    const legacyPath = path.join(dir, "legacy-agents.json")
    await fs.writeFile(
      legacyPath,
      JSON.stringify([
        {
          id: "legacy-worker",
          name: "Legacy Worker",
          role: "executor",
          pinnedRole: "executor",
          pinnedActorId: "legacy-worker",
          forceHold: false,
          transport: "mcp_stdio",
          description: "legacy",
          builtin: false,
          createdAt: "2026-12-01T00:00:00+08:00",
        },
      ]),
      "utf8",
    )
    const legacyLoaded = await listRegisteredAgents({ agentsPath: legacyPath })
    expect(legacyLoaded.find((a) => a.id === "legacy-worker")?.harnessMode).toBe("guided")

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
