import { PageHeader } from "@/components/page-header"
import { getMeritBook, getOfficials, getProjects } from "@/lib/data"
import { MeritWorkspace } from "./merit-workspace"

export default function MeritPage() {
  const records = getMeritBook()
  const officials = getOfficials()
  const projects = getProjects()

  return (
    <>
      <PageHeader title="功劳簿" titleEn="Contribution Tracking + Reputation" description="沉淀每个 Agent 的任务表现、贡献值、常见问题和升降级记录。" />
      <MeritWorkspace records={records} officials={officials} projects={projects} />
    </>
  )
}
