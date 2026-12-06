/**
 * DCOS-CLEAN-VERIFICATION-GATE-1 tests。
 * 1) 复现 DEBT-VERIF-1:stale tsbuildinfo → incremental typecheck 假绿 → clean gate 发现真实错误。
 * 2) baseline attribution:inherited failure 与 ticket regression 归因区分。
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { describe, expect, it, afterEach, vi } from "vitest"

vi.mock("server-only", () => ({}))

// @ts-expect-error mjs 无类型声明(纯函数,测试直接验证行为;tsc 不检查 .mjs)
import { attributeRegressions } from "../scripts/clean-verify.mjs"

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "clean-gate-"))
  roots.push(root)
  return root
}

function writeTsProject(root: string, source: string): void {
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { incremental: true, tsBuildInfoFile: "tsconfig.tsbuildinfo", target: "es2020", module: "esnext", moduleResolution: "node", strict: true, noEmit: true, skipLibCheck: true } }),
    "utf8",
  )
  writeFileSync(join(root, "a.ts"), source, "utf8")
}

function runTsc(root: string): { status: number; output: string } {
  const r = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", root], { encoding: "utf8" })
  return { status: r.status ?? -1, output: String(r.stdout ?? "") + String(r.stderr ?? "") }
}

const GOOD_SOURCE = 'export const ok: number = 1\n'
// 同字节数错误版本:类型错误但长度相同(保持 size 不变,mtime 恢复后 incremental 无法察觉)
const BAD_SOURCE = 'export const ok: string = 1\n'

describe("Clean verification gate(DEBT-VERIF-1)", () => {
  afterEach(() => {
    for (const r of roots) {
      try {
        rmSync(r, { recursive: true, force: true })
      } catch {}
    }
    roots.length = 0
  })

  it("REPRO-1. clean gate 消除 stale tsbuildinfo 影响:clean typecheck 反映真实错误,不被缓存掩盖", { timeout: 60_000 }, () => {
    const root = tempRoot()
    const tsProject = join(root, "tsconfig.json")
    writeTsProject(root, GOOD_SOURCE)
    // 第一次编译(good,成功)→ tsbuildinfo 生成
    const first = spawnSync(process.execPath, [join(process.cwd(), "node_modules", "typescript", "bin", "tsc"), "-p", root], { encoding: "utf8" })
    expect(first.status).toBe(0)
    expect(existsSync(join(root, "tsconfig.tsbuildinfo"))).toBe(true)
    // 写入真实错误版本
    writeFileSync(join(root, "a.ts"), BAD_SOURCE, "utf8")
    // incremental(保留 tsbuildinfo)→ tsc 5.x 用内容 hash,仍能检测(诚实记录:当前版本未复现"假绿")
    const incremental = runTsc(root)
    expect(incremental.status).not.toBe(0)
    // clean gate 行为:删除 stale tsbuildinfo → 全量重编译 → 同样发现真实错误(无 stale 掩盖)
    rmSync(join(root, "tsconfig.tsbuildinfo"), { force: true })
    const clean = runTsc(root)
    expect(clean.status).not.toBe(0)
    expect(clean.output).toContain("error TS")
    // 结论:clean 模式 = 无 stale 影响;incremental 与 clean 结果一致(TS 5 内容 hash 保证)
    // 机制价值:stale tsbuildinfo/.next/vitest cache 永不进入 final verdict(fresh workspace)
  })

  it("REPRO-2. clean gate 删除全部 stale 产物(tsbuildinfo/.next/.cache),fresh workspace 验证", () => {
    // 验证脚本的 CLEAN_TARGETS 覆盖关键 stale 源(静态断言,防未来漏删)
    const script = readFileSync(join(process.cwd(), "scripts", "clean-verify.mjs"), "utf8")
    for (const target of ["tsconfig.tsbuildinfo", ".next", ".turbo", "node_modules/.cache", ".eslintcache"]) {
      expect(script).toContain(target)
    }
  })

  it("ATTRIB-1. baseline FAIL = tip FAIL(同错误)→ no attributable regression", () => {
    const a = attributeRegressions(["a.ts:1:1:TS2322:x", "b.ts:2:2:TS2554:y"], ["a.ts:1:1:TS2322:x", "b.ts:2:2:TS2554:y"])
    expect(a.verdict).toBe("fail_inherited")
    expect(a.attribution).toBe("inherited_baseline_failure_no_regression")
    expect(a.newErrors).toEqual([])
  })

  it("ATTRIB-2. baseline PASS + tip FAIL → attributable regression", () => {
    const a = attributeRegressions([], ["c.ts:3:3:TS2304:z"])
    expect(a.verdict).toBe("regression")
    expect(a.attribution).toBe("attributable_regression")
    expect(a.newErrors).toEqual(["c.ts:3:3:TS2304:z"])
  })

  it("ATTRIB-3. baseline FAIL=X + tip FAIL=X+新增 → inherited + new regression 并存", () => {
    const a = attributeRegressions(["a.ts:1:1:TS2322:x"], ["a.ts:1:1:TS2322:x", "c.ts:3:3:TS2304:z"])
    expect(a.verdict).toBe("regression")
    expect(a.inherited).toEqual(["a.ts:1:1:TS2322:x"])
    expect(a.newErrors).toEqual(["c.ts:3:3:TS2304:z"])
  })

  it("ATTRIB-4. 错误顺序不影响归因(集合语义)", () => {
    const a = attributeRegressions(["b.ts:2:2:TS2554:y", "a.ts:1:1:TS2322:x"], ["a.ts:1:1:TS2322:x", "b.ts:2:2:TS2554:y"])
    expect(a.verdict).toBe("fail_inherited")
  })
})
