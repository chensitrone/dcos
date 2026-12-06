import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { verifyProvenance } from "./provenance-lib.mjs";

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rootIndex = process.argv.indexOf("--root");
const serverRoot = rootIndex >= 0 && process.argv[rootIndex + 1] ? resolve(process.argv[rootIndex + 1]) : defaultRoot;

try {
  const manifest = await verifyProvenance(serverRoot);
  process.stdout.write(`${JSON.stringify({ verified: true, sourceAnchorCommit: manifest.source.anchorCommit, sourceDigest: manifest.source.digest, artifactSha256: manifest.artifact.sha256, manifestDigest: manifest.manifestDigest })}\n`);
} catch (error) {
  process.stderr.write(`DCOS MCP provenance verification failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
