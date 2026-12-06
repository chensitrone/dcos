---
name: new-api-route
description: 在 digital-court-os 下新增 API 路由时使用，检查现行鉴权、输入校验、端点写入闸门与存储契约。
disable-model-invocation: true
---

# 新建 API 路由

先读最接近的现有 handler、鉴权函数与目标 Store，再实现。参考 `app/api/court-board/comment/handler.ts`、`lib/dcos-api-auth.ts` 和 `lib/court-board-store.ts`；不要只复制 route.ts 转发层。

## 鉴权与解析示例

以下是独立的校验预览示例，不是通用持久化实现。真实路由应按其业务契约实现，而非保留预览作为已实现写入。

```ts
import { NextRequest, NextResponse } from "next/server"
import { requireConfiguredApiKey } from "@/lib/dcos-api-auth"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function POST(req: NextRequest) {
  // 脚本/外部回调使用显式 API key；返回值是错误响应或 null。
  const authError = requireConfiguredApiKey(req)
  if (authError) return authError

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "请求体必须是合法 JSON" }, { status: 400 })
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: "请求体必须是对象" }, { status: 400 })
  }
  if (
    !("field" in body) || typeof body.field !== "string" ||
    !body.field.trim() || body.field.length > 100 ||
    Object.keys(body).some(key => key !== "field")
  ) {
    return NextResponse.json({ error: "仅接受非空且最多 100 字符的 field" }, { status: 400 })
  }
  return NextResponse.json({ dryRun: true, preview: body.field })
}
```

示例的字段与 100 字符限制仅为演示；实际字段、长度、枚举与控制字符限制按业务契约制定。浏览器/operator 写入按现行端点使用 `checkDcosWriteAccess`；不自行发明同源鉴权豁免。

## 持久化规则

- `court_board.json`：通过正式 API / 既有 Store 事务与状态机更新；不得在新路由直接覆盖文件。实际写入闸门以目标 handler 为准，不能用一个全局开关替代所有端点契约。
- `publish_approvals.json`：仅发布审批 API 管理，遵守专用会话闸门；不代表允许命令执行或发布。
- 其他 mock JSON：默认 dry-run；只有对应明确授权和 `DCOS_ALLOW_JSON_WRITE=true` 才可写入。dry-run 不得产生临时文件或其他持久化副作用。
- 复用已有 Store 的序列化事务与原子替换。`fs.writeFile(target, ...)` 不是原子更新；临时文件 + rename 也不能单独解决并发读改写的丢失更新。
- 确需新增持久化实现时，先定义并发边界、失败恢复、同目录唯一临时文件、失败清理与原子替换。不要为了套模板另造通用存储框架。

## 验收

- 非法 JSON、null、数组、字段类型/长度/枚举错误得到明确 4xx。
- 未配置鉴权、错误凭据不能写入；鉴权函数的返回值按实际签名处理。
- 默认 dry-run 无副作用；写入使用目标端点真实闸门，不修改持久配置开启权限。
- 验证并发、失败恢复与幂等性中本次涉及的行为；不重复生成功劳或跳过状态机。
- 不向客户端返回原始堆栈、密钥或内部路径。
- 运行相关路由测试及项目规定门禁；涉及 board 契约时检查其校验与下游兼容。
- 实际新增或修改 API 后，按当前委派规则可交 `api-route-auditor` 做有边界的只读复审；仅编辑本技能无需启动路由审查。
