import { ArrowDown } from "lucide-react"
import { Badge } from "@/components/ui/badge"

type NarrativeGraphNode = {
  title: string
  description?: string
  tone?: "problem" | "memory" | "rule" | "growth" | "impact"
}

type NarrativeGraphProps = {
  title: string
  caption?: string
  nodes: NarrativeGraphNode[]
}

const toneLabel: Record<NonNullable<NarrativeGraphNode["tone"]>, string> = {
  problem: "问题",
  memory: "复盘",
  rule: "制度",
  growth: "成长",
  impact: "影响",
}

export function NarrativeGraph({ title, caption, nodes }: NarrativeGraphProps) {
  const safeNodes = nodes.length > 0 ? nodes : [{ title: "故事仍在形成", description: "系统还在等待更多任务、复盘或制度记录。", tone: "memory" as const }]

  return (
    <article className="rounded-md border bg-background p-5">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">本地生成组织叙事</Badge>
        <h3 className="font-semibold leading-6">{title}</h3>
      </div>
      {caption ? <p className="mt-2 text-sm leading-6 text-muted-foreground">{caption}</p> : null}
      <div className="mt-4 grid gap-2">
        {safeNodes.map((node, index) => (
          <div key={`${node.title}-${index}`} className="grid gap-2">
            <div className="rounded-md border bg-card px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{toneLabel[node.tone ?? "memory"]}</Badge>
                <span className="font-medium leading-6">{node.title || `叙事节点 ${index + 1}`}</span>
              </div>
              {node.description ? <p className="mt-2 text-sm leading-6 text-muted-foreground">{node.description}</p> : null}
            </div>
            {index < safeNodes.length - 1 ? (
              <div className="flex justify-center text-muted-foreground">
                <ArrowDown className="size-4" />
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </article>
  )
}
