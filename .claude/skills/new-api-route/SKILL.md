---
name: new-api-route
description: 在 digital-court-os 下新建一个符合项目约定的 Next.js API 路由（鉴权 + dry-run + 输入校验 + 原子 JSON 写）。当用户要"加一个 API 路由 / endpoint"时使用。
disable-model-invocation: true
---

# 新建 API 路由

在 `app/api/<name>/route.ts` 创建路由，**严格对齐既有约定**（见 `app/api/court-board/comment/route.ts`）。

## 必备骨架
```ts
import { NextRequest, NextResponse } from "next/server"
import { promises as fs } from "node:fs"
import path from "node:path"
import { requireConfiguredApiKey } from "@/lib/dcos-api-auth"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const dataPath = path.join(process.cwd(), "data", "<file>.json")

type RequestBody = {
  // 每个字段都用 unknown 起步，下面显式校验
  field?: unknown
}

function toIsoSeconds(date: Date) {
  const beijing = new Date(date.getTime() + 8 * 60 * 60 * 1000)
  return `${beijing.toISOString().slice(0, 19)}+08:00`
}

export async function POST(req: NextRequest) {
  // 1. 鉴权（写类路由必须）
  const auth = requireConfiguredApiKey(req)
  if (!auth.ok) return NextResponse.json({ error: "unauthorized" }, { status: 401 })

  // 2. 解析 + 显式校验
  const body = (await req.json()) as RequestBody
  if (typeof body.field !== "string") {
    return NextResponse.json({ error: "invalid field" }, { status: 400 })
  }

  // 3. 读 → 改 → 写，默认 dry-run
  const raw = await fs.readFile(dataPath, "utf8")
  const items = JSON.parse(raw)
  // ...mutate items...

  if (process.env.DCOS_ALLOW_JSON_WRITE !== "true") {
    return NextResponse.json({ dryRun: true, preview: body.field })
  }
  await fs.writeFile(dataPath, `${JSON.stringify(items, null, 2)}\n`, "utf8")
  return NextResponse.json({ ok: true })
}
```

## 检查清单（写完自检）
- [ ] `force-dynamic` + `runtime = "nodejs"`
- [ ] 写类路由有 API Key 鉴权
- [ ] 每个 body 字段都有 `typeof` / 白名单校验，非法返回 4xx
- [ ] 默认 dry-run，只有 `DCOS_ALLOW_JSON_WRITE=true` 才落盘
- [ ] `fs.writeFile` 整体序列化 + 尾部换行
- [ ] catch 不向客户端返回原始堆栈
- [ ] 若动到 `court_board.json` 结构 → 同步评估对 fanbox preflight 基线的影响
- [ ] `npx tsc --noEmit` 通过

写完建议交 `api-route-auditor` subagent 复审。
