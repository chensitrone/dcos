import { dirname, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import { ARTIFACT_PATH, verifyProvenance } from "./provenance-lib.mjs";

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

try {
  await verifyProvenance(serverRoot);
  await import(pathToFileURL(resolve(serverRoot, ARTIFACT_PATH)).href);
} catch (error) {
  process.stderr.write(`DCOS MCP verified startup denied: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
