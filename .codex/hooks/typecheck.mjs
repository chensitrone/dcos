#!/usr/bin/env node
// PostToolUse hook：仅当本次编辑的是 .ts / .tsx 文件时跑一遍 `tsc --noEmit`。
// 非 ts 文件直接放行，所以改样式 / 配置 / 文档不会触发。
//
// 注意：tsc 校验的是整个项目，单次可能耗数秒。嫌慢就删本文件，
// 或移除 .claude/settings.json 里对应的 PostToolUse hook。
//
// 用当前 node 直接执行 tsc 的 JS 入口（不走 npx / 不开 shell:true），
// 与 lint.mjs 保持一致，避免依赖 .cmd 解析与 shell。本 hook 不向命令
// 传入任何用户输入，无注入面。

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

if (!/\.(ts|tsx)$/.test(filePath)) process.exit(0)

const tscBin = path.join(process.cwd(), "node_modules", "typescript", "lib", "tsc.js")
if (!existsSync(tscBin)) process.exit(0) // 未安装 typescript 就放行，不阻断编辑

const res = spawnSync(process.execPath, [tscBin, "--noEmit"], { encoding: "utf8" })
if (res.stdout) process.stdout.write(res.stdout.slice(-4000))
if (res.status !== 0 && res.stderr) process.stderr.write(res.stderr.slice(-2000))
process.exit(res.status ?? 0)
