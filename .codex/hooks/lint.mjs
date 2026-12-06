#!/usr/bin/env node
// PostToolUse hook：只对本次编辑的那一个文件跑 ESLint（不是全项目）。
// 这样历史遗留的 lint error 不会每次改文件都把你淹没——只看你刚动过的文件。
// 非 JS/TS 文件直接放行。
//
// 与 typecheck.mjs 的区别：tsc 必须全项目类型检查；eslint 可以精确只查单文件。
//
// 安全：filePath 来自工具传入的 stdin，绝不进 shell。这里用当前 node 直接执行
// eslint 的 JS 入口（不走 npx / 不开 shell:true），杜绝命令注入；再用 `--`
// 把 filePath 锁成位置参数，防止以 `-` 开头的路径被当成 eslint 选项走私。

import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"

let raw = ""
process.stdin.setEncoding("utf8")
for await (const chunk of process.stdin) raw += chunk
if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1) // 去掉可能的 UTF-8 BOM，否则 JSON.parse 失败会被 catch 静默放行

let filePath = ""
try {
  filePath = (JSON.parse(raw).tool_input || {}).file_path || ""
} catch {
  process.exit(0)
}

if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(filePath)) process.exit(0)

const eslintBin = path.join(process.cwd(), "node_modules", "eslint", "bin", "eslint.js")
if (!existsSync(eslintBin)) process.exit(0) // 未安装 eslint 就放行，不阻断编辑

// --no-warn-ignored：若该文件落在 eslint.config.mjs 的 ignores 内，静默放行而非报噪音。
const res = spawnSync(
  process.execPath,
  [eslintBin, "--no-warn-ignored", "--", filePath],
  { encoding: "utf8" },
)
if (res.stdout) process.stdout.write(res.stdout.slice(-4000))
if (res.status !== 0 && res.stderr) process.stderr.write(res.stderr.slice(-2000))
process.exit(res.status ?? 0)
