#!/usr/bin/env node
/**
 * DCOS Clean Verification Gate（DCOS-CLEAN-VERIFICATION-GATE-1 / DEBT-VERIF-1 收口）。
 *
 * 目标:final verification 默认 clean mode——绿灯不能由 stale tsbuildinfo / 并发脏状态 / 继承错误制造。
 *
 * 用法:
 *   node scripts/clean-verify.mjs                      # clean 全链(默认)
 *   node scripts/clean-verify.mjs --baseline <commit>  # 额外跑父提交 baseline,做 regression 归因
 *   node scripts/clean-verify.mjs --skip-build         # 跳过 build(快速型)
 *
 * 输出:stdout 最后一行是 JSON verification record;exit code = 0(全过)/1(有错)/2(脚本错误)。
 * 不修改被验证工单代码:只清理 stale 产物 + 跑验证 + 记录。
 */
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const CLEAN_TARGETS = [".next", ".turbo", "tsconfig.tsbuildinfo", "node_modules/.cache", ".eslintcache", "coverage"]

function run(cmd, args, opts = {}) {
  // Windows:Node spawn 不解析 .cmd shim → shell 模式(参数固定无特殊字符)
  const r = spawnSync(cmd, args, { cwd: opts.cwd ?? ROOT, encoding: "utf8", timeout: opts.timeout ?? 900_000, maxBuffer: 32 * 1024 * 1024, shell: true })
  return { status: r.status, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") }
}

function cleanWorkspace() {
  for (const target of CLEAN_TARGETS) {
    const p = join(ROOT, target)
    if (existsSync(p)) {
      rmSync(p, { recursive: true, force: true })
    }
  }
}

function cleanTypecheck() {
  // clean mode:tsbuildinfo 已删 → 全量编译(无 incremental 影响)
  return run("npx", ["tsc", "--noEmit"])
}

function incrementalTypecheck() {
  // incremental mode:保留 tsbuildinfo(对比用;final verdict 不用它)
  return run("npx", ["tsc", "--noEmit"])
}

function parseTscErrors(output) {
  const lines = String(output).split("\n")
  const errors = []
  for (const line of lines) {
    const m = line.match(/^(.+\.(?:ts|tsx))\((\d+),(\d+)\):\s*error TS(\d+):\s*(.+)$/)
    if (m) errors.push(`${m[1]}:${m[2]}:${m[3]}:TS${m[4]}:${m[5]}`)
  }
  return errors
}

/** baseline attribution:错误集合归因。 */
export function attributeRegressions(baselineErrors, tipErrors) {
  const baseline = new Set(baselineErrors)
  const tip = new Set(tipErrors)
  const inherited = [...baseline].filter((e) => tip.has(e)).sort()
  const newErrors = [...tip].filter((e) => !baseline.has(e)).sort()
  if (baseline.size === 0 && tip.size === 0) return { verdict: "pass", attribution: "clean", inherited, newErrors }
  if (newErrors.length > 0) return { verdict: "regression", attribution: "attributable_regression", inherited, newErrors }
  if (baseline.size > 0 && tip.size === baseline.size) return { verdict: "fail_inherited", attribution: "inherited_baseline_failure_no_regression", inherited, newErrors }
  return { verdict: "fail", attribution: "unknown_attribution", inherited, newErrors }
}

/** baseline 检出:在独立 git worktree 检父提交跑 clean typecheck(不污染当前 workspace)。 */
function runBaselineTypecheck(commit) {
  const worktree = mkdtempSync(join(tmpdir(), "dcos-baseline-"))
  try {
    const checkout = run("git", ["-C", ROOT, "worktree", "add", "--detach", worktree, commit])
    if (checkout.status !== 0) {
      return { ok: false, reason: "worktree_add_failed:" + checkout.stderr.slice(0, 200) }
    }
    // baseline worktree 无 node_modules → 用主 workspace 的 symlink 或跳过依赖安装(只 typecheck 需要 tsconfig 解析)
    // 最小方案:基线只跑 tsc --noEmit(依赖 node_modules——用主 workspace 的 node_modules symlink)
    const nm = join(worktree, "node_modules")
    if (!existsSync(nm)) {
      run("cmd", ["/c", "mklink", "/J", nm.replace(/\//g, "\\"), join(ROOT, "node_modules").replace(/\//g, "\\")])
    }
    for (const t of CLEAN_TARGETS) {
      const p = join(worktree, t)
      if (existsSync(p)) rmSync(p, { recursive: true, force: true })
    }
    const r = run("npx", ["tsc", "--noEmit"], { cwd: worktree })
    return { ok: true, errors: parseTscErrors(r.stdout + r.stderr) }
  } finally {
    try {
      run("git", ["-C", ROOT, "worktree", "remove", "--force", worktree])
    } catch {}
  }
}

async function main() {
  const args = process.argv.slice(2)
  const baselineIdx = args.indexOf("--baseline")
  const baselineCommit = baselineIdx >= 0 ? args[baselineIdx + 1] : undefined
  const skipBuild = args.includes("--skip-build")

  const record = {
    gate: "dcos-clean-verification-gate-v1",
    mode: baselineCommit ? "clean_with_baseline" : "clean",
    startedAt: new Date().toISOString(),
    workspace: ROOT,
    steps: {},
  }

  // 1) clean workspace(fresh/isolated:无 stale tsbuildinfo / incremental 影响)
  cleanWorkspace()
  record.cleaned = CLEAN_TARGETS.filter((t) => existsSync(join(ROOT, t)) === false)

  // 2) full typecheck(clean)
  const tc = cleanTypecheck()
  const tipErrors = parseTscErrors(tc.stdout + tc.stderr)
  record.steps.typecheck = { status: tc.status, errorCount: tipErrors.length, errors: tipErrors }

  // 3) baseline attribution(可选 --baseline)
  let attribution = { verdict: tipErrors.length === 0 ? "pass" : "fail", attribution: "no_baseline", inherited: [], newErrors: [] }
  if (baselineCommit) {
    const baseline = runBaselineTypecheck(baselineCommit)
    if (!baseline.ok) {
      record.baseline = { status: "error", reason: baseline.reason }
    } else {
      attribution = attributeRegressions(baseline.errors, tipErrors)
      record.baseline = { commit: baselineCommit, errorCount: baseline.errors.length, errors: baseline.errors }
    }
  } else {
    attribution = { verdict: tipErrors.length === 0 ? "pass" : "fail", attribution: "no_baseline", inherited: [], newErrors: tipErrors }
  }
  record.attribution = attribution

  // 4) lint
  const lint = run("npx", ["eslint", "."])
  record.steps.lint = { status: lint.status, errorCount: (lint.stdout + lint.stderr).split("\n").filter((l) => l.includes(" error ")).length }

  // 5) build
  if (!skipBuild) {
    const build = run("npm", ["run", "build"])
    record.steps.build = { status: build.status }
  } else {
    record.steps.build = { status: "skipped" }
  }

  // 6) serialized tests(vitest 4:--no-file-parallelism 串行跑文件,防并发干扰)
  const test = run("npx", ["vitest", "run", "--no-file-parallelism"])
  const testSummary = (test.stdout.match(/Tests\s+(\d+) passed.*?(\d+) failed/) ?? [])[0] ?? ""
  record.steps.test = { status: test.status, summary: testSummary !== "" ? testSummary : ((test.stdout.match(/Tests\s+[\d\s\w]+/) ?? [])[0] ?? "") }

  // 7) verdict
  const typecheckPass = record.steps.typecheck.status === 0
  const lintPass = record.steps.lint.status === 0
  const buildPass = skipBuild || record.steps.build.status === 0
  const testPass = record.steps.test.status === 0
  const baselineClear = !baselineCommit || attribution.verdict !== "regression"
  record.verdict = typecheckPass && lintPass && buildPass && testPass && baselineClear ? "PASS" : "FAIL"
  record.finishedAt = new Date().toISOString()

  process.stdout.write(JSON.stringify(record, null, 2) + "\n")
  process.exit(record.verdict === "PASS" ? 0 : 1)
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    process.stderr.write("clean-verify error: " + String(err) + "\n")
    process.exit(2)
  })
}
