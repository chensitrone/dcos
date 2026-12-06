import { NextRequest, NextResponse } from "next/server"
import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"

export async function GET(request: NextRequest) {
  // DCOS-AUTH-XFF-HARDENING-1：统一显式凭据，未配置密钥不再放行。
  const authError = checkDcosWriteAccess(request)
  if (authError) return authError

  const { searchParams } = new URL(request.url)
  const projectId = searchParams.get("projectId")

  const demoNarrative = projectId === "digital-court-os"
    ? {
        id: "narr-demo-001",
        title: "DC x FanBox 双向闭环首次实现",
        summary:
          "Digital Court OS 通过 FanBox launcher 完成真实执行证据回填演练。这标志着系统从任务调度走向组织记忆闭环。",
        chain: [
          { id: "evt-001", type: "task.created", at: "2026-06-10T12:00:00", title: "创建 Z-DC-019：FanBox launcher" },
          { id: "evt-002", type: "task.dispatched", at: "2026-06-10T12:30:00", title: "任务分发给工部" },
          { id: "evt-003", type: "task.reported", at: "2026-06-10T21:53:28", title: "完成 Python launcher 原型" },
          { id: "evt-004", type: "task.reviewed", at: "2026-06-10T22:30:00", title: "御史台进入审核" },
          { id: "evt-005", type: "world_model.updated", at: "2026-06-10T23:00:00", title: "FanBox 回填链路进入本地演练" },
        ],
        outcome: "DC x FanBox 融合进入可验证阶段，Agent 执行结果可以沉淀为组织记忆。",
        impact_level: "high",
        status: "active",
      }
    : null

  return NextResponse.json({
    success: true,
    narratives: demoNarrative ? [demoNarrative] : [],
    note: demoNarrative
      ? "Local dev demo narrative. No external service is called."
      : "Local dev mode: no narrative database is connected.",
  })
}
