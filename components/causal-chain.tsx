import { ArrowDown } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import type { ImpactChainStep } from "@/lib/types"

type CausalChainProps = {
  title: string
  summary?: string
  steps: ImpactChainStep[]
  outcome?: string
  impactLevel?: "low" | "medium" | "high"
  sourceLabel?: string
  compact?: boolean
}

const typeLabels: Record<ImpactChainStep["type"], string> = {
  task: "任务",
  review: "复盘",
  rule: "制度",
  growth: "成长",
  partnership: "协作",
  milestone: "里程碑",
}

function fallbackStep(step: ImpactChainStep, index: number): ImpactChainStep {
  return {
    title: step.title || `阶段 ${index + 1}`,
    description: step.description || "这一阶段仍在沉淀证据，后续会由任务、复盘或制度记录补全。",
    type: step.type || "milestone",
  }
}

export function CausalChain({ title, summary, steps, outcome, impactLevel = "medium", sourceLabel, compact = false }: CausalChainProps) {
  const safeSteps = steps.length > 0 ? steps.map(fallbackStep) : [
    {
      title: "暂无完整链路",
      description: "系统还没有足够的任务、复盘或制度记录形成完整因果流。",
      type: "milestone" as const,
    },
  ]

  return (
    <article className={`rounded-md border bg-background ${impactLevel === "high" ? "border-primary shadow-soft" : ""} ${compact ? "p-4" : "p-5"}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {sourceLabel ? <Badge variant="outline">{sourceLabel}</Badge> : null}
            <Badge variant={impactLevel === "high" ? "default" : "secondary"}>{impactLevel === "high" ? "高影响" : impactLevel === "medium" ? "中影响" : "低影响"}</Badge>
          </div>
          <h3 className="mt-3 text-base font-semibold leading-6 tracking-normal break-keep">{title || "未命名因果链"}</h3>
          {summary ? <p className="mt-2 text-sm leading-6 text-muted-foreground">{summary}</p> : null}
        </div>
      </div>

      <div className="mt-5 grid gap-2">
        {safeSteps.map((step, index) => (
          <div key={`${step.title}-${index}`} className="grid gap-2">
            <div className="grid gap-3 rounded-md border bg-card px-4 py-3 sm:grid-cols-[7rem_1fr]">
              <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary text-[11px] text-primary-foreground">{index + 1}</span>
                <span className="break-keep">{typeLabels[step.type]}</span>
              </div>
              <div className="min-w-0">
                <div className="font-medium leading-6 break-keep">{step.title}</div>
                <p className="mt-1 text-sm leading-6 text-muted-foreground">{step.description}</p>
              </div>
            </div>
            {index < safeSteps.length - 1 ? (
              <div className="flex justify-center text-muted-foreground">
                <ArrowDown className="h-4 w-4" />
              </div>
            ) : null}
          </div>
        ))}
      </div>

      {outcome ? (
        <div className="mt-4 rounded-md border border-primary/30 bg-primary/5 px-4 py-3">
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">最终影响</div>
          <p className="mt-1 text-sm leading-6">{outcome}</p>
        </div>
      ) : null}
    </article>
  )
}
