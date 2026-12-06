import { PageHeader } from "@/components/page-header"
import { getAgentProfiles, getOfficials, getProjects, getRules, getTaskReviews, getTasks } from "@/lib/data"
import { ReviewWorkspace } from "./review-workspace"

export default function ReviewsPage() {
  const reviews = getTaskReviews()
  const rules = getRules()
  const projects = getProjects()
  const officials = getOfficials()
  const tasks = getTasks()
  const profiles = getAgentProfiles()

  return (
    <>
      <PageHeader
        title="任务复盘中心"
        titleEn="Review & Retrospective"
        description="把任务结果转化为组织记忆：为什么成败、下次派给谁、哪些规则应该沉淀，以及哪些 Agent 应该奖惩或调岗。"
      />
      <ReviewWorkspace reviews={reviews} rules={rules} projects={projects} officials={officials} tasks={tasks} profiles={profiles} />
    </>
  )
}
