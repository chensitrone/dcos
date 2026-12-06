/**
 * Workspace Reality Reader:DCOS 观察仓库真实状态的唯一来源。
 * Git 提供 observed reality;lease 只声明 intent。
 * 所有函数可注入(fixture 测试);真实实现走 git CLI。
 */
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export type RepositoryReality = {
  head: string
  /** 当前工作区相对 HEAD 的 dirty 路径(tracked modified/staged/untracked/deleted/renamed)。 */
  dirtyPaths: string[]
  /** 相对 baseCommit 的全部实际变更路径(含 committed + worktree + untracked)。 */
  changedPathsSinceBase: string[]
}

export interface WorkspaceRealityReader {
  readReality(repositoryPath: string, baseCommit?: string): Promise<RepositoryReality>
}

/**
 * 真实 Git 实现。
 * dirtyPaths:`git status --porcelain` 的路径(含 untracked ??)。
 * changedPathsSinceBase:`git diff --name-only <base>` + staged + untracked 的并集。
 * 重命名用 --name-status -M 取新路径。
 */
export class GitWorkspaceRealityReader implements WorkspaceRealityReader {
  private async git(repositoryPath: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync("git", ["-C", repositoryPath, ...args], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
    return String(stdout)
  }

  async readReality(repositoryPath: string, baseCommit?: string): Promise<RepositoryReality> {
    const head = (await this.git(repositoryPath, ["rev-parse", "HEAD"])).trim()
    const porcelain = (await this.git(repositoryPath, ["status", "--porcelain"])).trim()
    const dirtyPaths = parsePorcelainPaths(porcelain)
    const changedSinceBase = new Set<string>()
    if (baseCommit) {
      const committed = await this.git(repositoryPath, ["diff", "--name-only", baseCommit])
      const staged = await this.git(repositoryPath, ["diff", "--cached", "--name-only", baseCommit])
      for (const line of (committed + String.fromCharCode(10) + staged).split(String.fromCharCode(10))) {
        const p = line.trim()
        if (p) changedSinceBase.add(p)
      }
    }
    for (const p of dirtyPaths) changedSinceBase.add(p)
    return { head, dirtyPaths, changedPathsSinceBase: [...changedSinceBase].sort() }
  }
}

/** 解析 `git status --porcelain` 输出;重命名/复制取 -> 后的新路径。 */
export function parsePorcelainPaths(porcelain: string): string[] {
  const paths: string[] = []
  const lines = porcelain.split(String.fromCharCode(10))
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (trimmed.includes("->")) {
      const newPath = trimmed.split("->").pop()?.trim() ?? ""
      if (newPath) paths.push(newPath)
    } else {
      const rest = trimmed.slice(2).trim().replace(/^"(.*)"$/, "$1")
      if (rest) paths.push(rest)
    }
  }
  return [...new Set(paths)].sort()
}
