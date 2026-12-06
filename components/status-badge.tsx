import { Badge } from "@/components/ui/badge"
import type { OfficialStatus, RiskLevel, TaskPriority, TaskStatus } from "@/lib/types"

type StatusBadgeProps = {
  value: OfficialStatus | TaskStatus | TaskPriority | RiskLevel | string
}

const strongValues = new Set(["紧急", "高", "执行中", "待审核"])
const quietValues = new Set(["低", "空闲", "已完成", "已归档"])

export function StatusBadge({ value }: StatusBadgeProps) {
  const variant = strongValues.has(value) ? "default" : quietValues.has(value) ? "muted" : "secondary"

  return <Badge variant={variant}>{value}</Badge>
}
