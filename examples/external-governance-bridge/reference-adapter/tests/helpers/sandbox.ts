import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { sha256Hex } from "../../src/protocol/canonicalize"

export interface SandboxFileInfo {
  content: string
  sha256: string
  mtimeMs: number
}

export interface TestSandbox {
  rootDir: string
  filesDir: string
  stateDir: string
  writeFile(relPath: string, content: string): Promise<SandboxFileInfo>
  readFileInfo(relPath: string): Promise<SandboxFileInfo>
  cleanup(): Promise<void>
}

export async function createSandbox(prefix = "dcos-bridge-ct-"): Promise<TestSandbox> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), prefix))
  const filesDir = path.join(rootDir, "files")
  const stateDir = path.join(rootDir, "state")
  await mkdir(filesDir, { recursive: true })
  await mkdir(stateDir, { recursive: true })

  return {
    rootDir,
    filesDir,
    stateDir,
    async writeFile(relPath: string, content: string): Promise<SandboxFileInfo> {
      const fullPath = path.join(filesDir, relPath)
      await mkdir(path.dirname(fullPath), { recursive: true })
      await writeFile(fullPath, content, "utf8")
      const [bytes, fileStat] = await Promise.all([readFile(fullPath), stat(fullPath)])
      return {
        content: bytes.toString("utf8"),
        sha256: sha256Hex(bytes),
        mtimeMs: fileStat.mtimeMs,
      }
    },
    async readFileInfo(relPath: string): Promise<SandboxFileInfo> {
      const fullPath = path.join(filesDir, relPath)
      const [bytes, fileStat] = await Promise.all([readFile(fullPath), stat(fullPath)])
      return {
        content: bytes.toString("utf8"),
        sha256: sha256Hex(bytes),
        mtimeMs: fileStat.mtimeMs,
      }
    },
    async cleanup(): Promise<void> {
      await rm(rootDir, { recursive: true, force: true })
    },
  }
}
