import { cp, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const verifyScript = resolve(serverRoot, "scripts", "verify-provenance.mjs");
const tempRoots: string[] = [];

async function fixtureRoot() {
  const root = await mkdtemp(resolve(tmpdir(), "dcos-mcp-provenance-"));
  tempRoots.push(root);
  for (const path of ["package.json", "package-lock.json", "tsconfig.json", "provenance.json", "src", "dist"]) {
    await cp(resolve(serverRoot, path), resolve(root, path), { recursive: true });
  }
  return root;
}

function verify(root: string) {
  return spawnSync(process.execPath, [verifyScript, "--root", root], { encoding: "utf8" });
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("MCP runnable artifact provenance", () => {
  it("verifies the tracked source/build/artifact attestation", async () => {
    const root = await fixtureRoot();
    const result = verify(root);
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout.trim());
    expect(output).toMatchObject({ verified: true });
    expect(output.sourceAnchorCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(output.sourceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(output.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(output.manifestDigest).toMatch(/^[0-9a-f]{64}$/);

    const manifest = JSON.parse(await readFile(resolve(root, "provenance.json"), "utf8"));
    expect(manifest.authority).toEqual({
      role: "runnable_artifact_provenance_only",
      canCreateExecution: false,
      canChangeBoardStatus: false,
      canFinalize: false,
      canWriteExternal: false,
      finalTruthAuthority: false,
    });
  });

  it("fails closed when the runnable bundle bytes drift", async () => {
    const root = await fixtureRoot();
    await writeFile(resolve(root, "dist", "server.bundle.mjs"), "// tampered\n", "utf8");
    const result = verify(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("runnable artifact provenance mismatch");
  });

  it("fails closed when reviewed source bytes drift", async () => {
    const root = await fixtureRoot();
    const source = resolve(root, "src", "index.ts");
    await writeFile(source, `${await readFile(source, "utf8")}\n// unreviewed drift\n`, "utf8");
    const result = verify(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reviewed source provenance mismatch");
  });

  it("fails closed when a new unreviewed source file appears", async () => {
    const root = await fixtureRoot();
    await writeFile(resolve(root, "src", "unreviewed.ts"), "export const drift = true;\n", "utf8");
    const result = verify(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reviewed source provenance mismatch");
  });

  it("fails closed when provenance attempts authority expansion", async () => {
    const root = await fixtureRoot();
    const path = resolve(root, "provenance.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    manifest.authority.canFinalize = true;
    await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const result = verify(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("provenance authority escalation detected");
  });

  it("fails closed when the tracked attestation is absent", async () => {
    const root = await fixtureRoot();
    await unlink(resolve(root, "provenance.json"));
    const result = verify(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("provenance manifest unavailable");
  });
});
