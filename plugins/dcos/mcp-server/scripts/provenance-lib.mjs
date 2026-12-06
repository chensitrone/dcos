import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { resolve, relative, sep } from "node:path";

export const PROVENANCE_SCHEMA_VERSION = 1;
export const PROVENANCE_FILE = "provenance.json";
export const ARTIFACT_PATH = "dist/server.bundle.mjs";
const FIXED_SOURCE_INPUTS = ["package.json", "package-lock.json", "tsconfig.json"];

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeText(value) {
  return value.replace(/\r\n?/g, "\n");
}

function canonicalJson(value) {
  return JSON.stringify(value);
}

function toPosix(path) {
  return path.split(sep).join("/");
}

async function listTypeScriptFiles(root) {
  const sourceRoot = resolve(root, "src");
  const output = [];
  async function walk(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`provenance source symlink rejected: ${entry.name}`);
      if (entry.isDirectory()) {
        await walk(absolute);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        output.push(toPosix(relative(root, absolute)));
      }
    }
  }
  await walk(sourceRoot);
  return output.sort();
}

export async function discoverSourceInputs(root) {
  return [...FIXED_SOURCE_INPUTS, ...(await listTypeScriptFiles(root))].sort();
}

async function hashNormalizedTextFile(root, path) {
  const absolute = resolve(root, path);
  const info = await stat(absolute);
  if (!info.isFile()) throw new Error(`provenance input is not a file: ${path}`);
  const text = await readFile(absolute, "utf8");
  return sha256(Buffer.from(normalizeText(text), "utf8"));
}

export async function computeSourceInventory(root) {
  const paths = await discoverSourceInputs(root);
  const files = [];
  for (const path of paths) files.push({ path, sha256: await hashNormalizedTextFile(root, path) });
  return { files, digest: sha256(canonicalJson(files)) };
}

export async function computeBuildContract(root) {
  const packageJson = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  const script = packageJson?.scripts?.build;
  const esbuildVersion = packageJson?.devDependencies?.esbuild;
  if (typeof script !== "string" || !script.trim()) throw new Error("provenance build script missing");
  if (typeof esbuildVersion !== "string" || !esbuildVersion.trim()) throw new Error("provenance esbuild version missing");
  const contract = { script, esbuildVersion };
  return { ...contract, digest: sha256(canonicalJson(contract)) };
}

export async function computeArtifact(root) {
  const absolute = resolve(root, ARTIFACT_PATH);
  const info = await stat(absolute);
  if (!info.isFile()) throw new Error(`runnable artifact missing: ${ARTIFACT_PATH}`);
  const bytes = await readFile(absolute);
  return { path: ARTIFACT_PATH, sha256: sha256(bytes), sizeBytes: bytes.length };
}

function manifestFacts(value) {
  return {
    schemaVersion: value.schemaVersion,
    artifact: value.artifact,
    source: value.source,
    build: value.build,
    authority: value.authority,
  };
}

export function computeManifestDigest(value) {
  return sha256(canonicalJson(manifestFacts(value)));
}

export async function createProvenanceManifest(root, sourceAnchorCommit) {
  if (!/^[0-9a-f]{40}$/i.test(sourceAnchorCommit)) throw new Error("source anchor commit must be a 40-character Git SHA");
  const [source, build, artifact] = await Promise.all([
    computeSourceInventory(root),
    computeBuildContract(root),
    computeArtifact(root),
  ]);
  const manifest = {
    schemaVersion: PROVENANCE_SCHEMA_VERSION,
    artifact,
    source: { anchorCommit: sourceAnchorCommit.toLowerCase(), digest: source.digest, files: source.files },
    build,
    authority: {
      role: "runnable_artifact_provenance_only",
      canCreateExecution: false,
      canChangeBoardStatus: false,
      canFinalize: false,
      canWriteExternal: false,
      finalTruthAuthority: false,
    },
  };
  return { ...manifest, manifestDigest: computeManifestDigest(manifest) };
}

function expectExactKeys(value, expected, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) throw new Error(`${label} contains unexpected or missing fields`);
}

function assertManifestShape(manifest) {
  expectExactKeys(manifest, ["schemaVersion", "artifact", "source", "build", "authority", "manifestDigest"], "provenance manifest");
  if (manifest.schemaVersion !== PROVENANCE_SCHEMA_VERSION) throw new Error("unsupported provenance schema version");
  expectExactKeys(manifest.artifact, ["path", "sha256", "sizeBytes"], "provenance artifact");
  expectExactKeys(manifest.source, ["anchorCommit", "digest", "files"], "provenance source");
  expectExactKeys(manifest.build, ["script", "esbuildVersion", "digest"], "provenance build");
  expectExactKeys(manifest.authority, ["role", "canCreateExecution", "canChangeBoardStatus", "canFinalize", "canWriteExternal", "finalTruthAuthority"], "provenance authority");
  if (manifest.artifact.path !== ARTIFACT_PATH) throw new Error("unexpected runnable artifact path");
  if (!/^[0-9a-f]{64}$/.test(manifest.artifact.sha256)) throw new Error("invalid artifact digest");
  if (!Number.isSafeInteger(manifest.artifact.sizeBytes) || manifest.artifact.sizeBytes <= 0) throw new Error("invalid artifact size");
  if (!/^[0-9a-f]{40}$/.test(manifest.source.anchorCommit)) throw new Error("invalid source anchor commit");
  if (!/^[0-9a-f]{64}$/.test(manifest.source.digest)) throw new Error("invalid source digest");
  if (!Array.isArray(manifest.source.files) || manifest.source.files.length === 0) throw new Error("source file inventory missing");
  if (!/^[0-9a-f]{64}$/.test(manifest.build.digest)) throw new Error("invalid build contract digest");
  if (!/^[0-9a-f]{64}$/.test(manifest.manifestDigest)) throw new Error("invalid manifest digest");
  if (
    manifest.authority.role !== "runnable_artifact_provenance_only" ||
    manifest.authority.canCreateExecution !== false ||
    manifest.authority.canChangeBoardStatus !== false ||
    manifest.authority.canFinalize !== false ||
    manifest.authority.canWriteExternal !== false ||
    manifest.authority.finalTruthAuthority !== false
  ) throw new Error("provenance authority escalation detected");
}

export async function verifyProvenance(root) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(resolve(root, PROVENANCE_FILE), "utf8"));
  } catch (error) {
    throw new Error(`provenance manifest unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  assertManifestShape(manifest);
  if (computeManifestDigest(manifest) !== manifest.manifestDigest) throw new Error("provenance manifest digest mismatch");

  const [source, build, artifact] = await Promise.all([
    computeSourceInventory(root),
    computeBuildContract(root),
    computeArtifact(root),
  ]);
  if (canonicalJson(source.files) !== canonicalJson(manifest.source.files) || source.digest !== manifest.source.digest) {
    throw new Error("reviewed source provenance mismatch");
  }
  if (canonicalJson(build) !== canonicalJson(manifest.build)) throw new Error("build contract provenance mismatch");
  if (canonicalJson(artifact) !== canonicalJson(manifest.artifact)) throw new Error("runnable artifact provenance mismatch");

  return manifest;
}
