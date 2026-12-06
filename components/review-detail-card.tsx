import { AlertTriangle, Brain, CheckCircle2, RotateCcw, TrendingUp } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { getOfficialName, getProjectName, getTaskTitle } from "@/lib/lookup"
import type { TaskReview } from "@/lib/types"

type ReviewDetailCardProps = {
  review: TaskReview
}

function BulletList({ items }: { items: string[] }) {
  if (items.length === 0) {
    return <p className="text-sm text-muted-foreground">无</p>
  }

  return (
    <ul className="grid gap-2 text-sm leading-6">
      {items.map((item) => (
        <li key={item} className="rounded-md bg-muted px-3 py-2">
          {item}
        </li>
      ))}
    </ul>
  )
}

export function ReviewDetailCard({ review }: ReviewDetailCardProps) {
  return (
    <div className="grid gap-4">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle>{review.id} · {getTaskTitle(review.taskId)}</CardTitle>
              <CardDescription className="mt-2">
                {getProjectName(review.projectId)} · {getOfficialName(review.ownerId)} 执行 · {getOfficialName(review.reviewerId)} 审核
              </CardDescription>
            </div>
            <Badge variant="outline">{review.result}</Badge>
          </div>
        </CardHeader>
        <CardContent className="grid gap-4 text-sm leading-6">
          <div>
            <div className="font-medium">主要结论</div>
            <p className="mt-1 text-muted-foreground">{review.summary}</p>
          </div>
          <div className="grid gap-4 md:grid-cols-3">
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">复盘时间</div>
              <div className="mt-2 font-medium">{review.reviewedAt}</div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">贡献值变化</div>
              <div className="mt-2 font-medium">{review.contributionDelta > 0 ? "+" : ""}{review.contributionDelta}</div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">下次推荐负责人</div>
              <div className="mt-2 font-medium">{getOfficialName(review.nextRecommendedOwnerId)}</div>
            </div>
          </div>
        </CardContent>
      </Card>

      <section className="grid gap-4 xl:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle>任务背景</CardTitle>
          </CardHeader>
          <CardContent className="text-sm leading-6 text-muted-foreground">{review.taskBackground}</CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>执行过程摘要</CardTitle>
          </CardHeader>
          <CardContent className="text-sm leading-6 text-muted-foreground">{review.executionSummary}</CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>审核意见</CardTitle>
          </CardHeader>
          <CardContent className="text-sm leading-6 text-muted-foreground">{review.reviewComment}</CardContent>
        </Card>
      </section>

      <section className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CheckCircle2 aria-hidden="true" className="size-4" />
              成功原因
            </CardTitle>
          </CardHeader>
          <CardContent>
            <BulletList items={review.successReasons} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <AlertTriangle aria-hidden="true" className="size-4" />
              失败原因
            </CardTitle>
          </CardHeader>
          <CardContent>
            <BulletList items={review.failureReasons} />
          </CardContent>
        </Card>
      </section>

      <section className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Brain aria-hidden="true" className="size-4" />
              经验沉淀
            </CardTitle>
            <CardDescription>这些规则进入组织记忆，但第一版不写回其他 JSON。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            {review.lessons.map((lesson) => (
              <div key={lesson} className="rounded-md border bg-background p-4 text-sm leading-6">
                {lesson}
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <RotateCcw aria-hidden="true" className="size-4" />
              下次注意事项
            </CardTitle>
          </CardHeader>
          <CardContent>
            <BulletList items={review.nextWarnings} />
          </CardContent>
        </Card>
      </section>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <TrendingUp aria-hidden="true" className="size-4" />
            对 Agent 的影响建议
          </CardTitle>
          <CardDescription>仅展示建议，不真实写入功劳簿或 Agent 画像。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 lg:grid-cols-2">
          {review.agentImpact.map((impact) => (
            <div key={impact.officialId} className="rounded-md border bg-background p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="font-medium">{getOfficialName(impact.officialId)}</div>
                <div className="flex flex-wrap gap-2">
                  <Badge variant={impact.contributionChange >= 0 ? "secondary" : "outline"}>
                    贡献 {impact.contributionChange >= 0 ? "+" : ""}{impact.contributionChange}
                  </Badge>
                  <Badge variant="outline">
                    成功率 {impact.successRateChange >= 0 ? "+" : ""}{impact.successRateChange}%
                  </Badge>
                </div>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                {impact.newTags.map((tag) => (
                  <Badge key={tag} variant="secondary">
                    {tag}
                  </Badge>
                ))}
              </div>
              <div className="mt-4 grid gap-3 text-sm leading-6">
                <p><span className="font-medium">岗位建议：</span>{impact.positionSuggestion}</p>
                <p className="text-muted-foreground"><span className="font-medium text-foreground">升降级建议：</span>{impact.rankSuggestion}</p>
              </div>
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  )
}
