import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createProvenanceManifest, discoverSourceInputs, PROVENANCE_FILE } from "./provenance-lib.mjs";

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const index = process.argv.indexOf("--source-commit");
const sourceCommit = index >= 0 ? process.argv[index + 1] : undefined;

try {
  if (!sourceCommit) throw new Error("usage: npm run provenance:attest -- --source-commit <40-char-sha>");
  execFileSync("git", ["cat-file", "-e", `${sourceCommit}^{commit}`], { cwd: serverRoot, stdio: "ignore" });
  const sourceInputs = await discoverSourceInputs(serverRoot);
  execFileSync("git", ["diff", "--quiet", sourceCommit, "--", ...sourceInputs], { cwd: serverRoot, stdio: "ignore" });
  const manifest = await createProvenanceManifest(serverRoot, sourceCommit);
  await writeFile(resolve(serverRoot, PROVENANCE_FILE), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify({ sourceAnchorCommit: manifest.source.anchorCommit, sourceDigest: manifest.source.digest, artifactSha256: manifest.artifact.sha256, manifestDigest: manifest.manifestDigest })}\n`);
} catch (error) {
  process.stderr.write(`DCOS MCP provenance attestation failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
