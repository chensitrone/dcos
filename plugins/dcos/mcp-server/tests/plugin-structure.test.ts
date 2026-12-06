import { readFile, readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = resolve(serverRoot, "..");
const repositoryRoot = resolve(pluginRoot, "..", "..");

describe("plugin structure", () => {
  it("declares the dcos plugin and its MCP server", async () => {
    const manifest = JSON.parse(await readFile(resolve(pluginRoot, ".codex-plugin", "plugin.json"), "utf8"));
    const mcp = JSON.parse(await readFile(resolve(pluginRoot, ".mcp.json"), "utf8"));

    expect(manifest).toMatchObject({ name: "dcos", version: "0.1.2", skills: "./skills/", mcpServers: "./.mcp.json" });
    expect(mcp.mcpServers.dcos).toMatchObject({ command: "node", cwd: "." });
    expect(mcp.mcpServers.dcos.args).toEqual(["./mcp-server/scripts/run-verified.mjs"]);

    const packageJson = JSON.parse(await readFile(resolve(serverRoot, "package.json"), "utf8"));
    expect(packageJson.scripts["provenance:attest"]).toBe("node scripts/attest-provenance.mjs");
    expect(packageJson.scripts["provenance:verify"]).toBe("node scripts/verify-provenance.mjs");
  });

  it("keeps all four skills discoverable with minimal front matter", async () => {
    const expected = ["decision-review", "governance-audit", "project-diagnosis", "task-orchestration"];
    const actual = (await readdir(resolve(pluginRoot, "skills"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    expect(actual).toEqual(expected);
    for (const skill of expected) {
      const source = await readFile(resolve(pluginRoot, "skills", skill, "SKILL.md"), "utf8");
      const frontMatter = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
      expect(frontMatter).toContain(`name: ${skill}`);
      expect(frontMatter).toContain("description:");
      expect(frontMatter).not.toMatch(/^version:/m);
    }
  });

  it("registers the plugin in the repository-local marketplace with a portable path", async () => {
    const marketplace = JSON.parse(
      await readFile(resolve(repositoryRoot, ".agents", "plugins", "marketplace.json"), "utf8"),
    );
    const plugin = marketplace.plugins.find((candidate: { name?: string }) => candidate.name === "dcos");

    expect(plugin).toMatchObject({
      source: { source: "local", path: "./plugins/dcos" },
      category: "Productivity",
    });
  });
});
