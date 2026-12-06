"use client"

import Link from "next/link"
import { useEffect, useState } from "react"
import { DataTable } from "@/components/data-table"
import { Badge } from "@/components/ui/badge"
import { getLocalMeritRecords } from "@/lib/local-store"
import type { LocalMeritRecord, MeritRecord, Official, Project } from "@/lib/types"

type MeritWorkspaceProps = {
  records: MeritRecord[]
  officials: Official[]
  projects: Project[]
}

export function MeritWorkspace({ records, officials, projects }: MeritWorkspaceProps) {
  const [localRecords, setLocalRecords] = useState<LocalMeritRecord[]>([])
  const getOfficialName = (officialId: string) => officials.find((official) => official.id === officialId)?.name ?? officialId
  const getProjectName = (projectId: string) => projects.find((project) => project.id === projectId)?.name ?? projectId

  useEffect(() => {
    setLocalRecords(getLocalMeritRecords())
  }, [])

  return (
    <>
      <DataTable
        rows={records}
        getRowKey={(record) => record.officialId}
        columns={[
          {
            header: "Agent",
            className: "min-w-32",
            cell: (record) => (
              <Link className="font-medium underline-offset-4 hover:underline" href={`/officials/${record.officialId}`}>
                {getOfficialName(record.officialId)}
              </Link>
            ),
          },
          { header: "完成任务数", className: "min-w-28", cell: (record) => record.completedTasks },
          { header: "成功任务数", className: "min-w-28", cell: (record) => record.successfulTasks },
          { header: "被驳回次数", className: "min-w-32", cell: (record) => record.rejectedTasks },
          { header: "贡献值", className: "min-w-24", cell: (record) => record.contribution },
          {
            header: "贡献值来源摘要",
            className: "min-w-80",
            cell: (record) => (
              <div className="grid gap-1.5">
                {record.contributionSources.map((source) => (
                  <div key={`${source.taskId}-${source.title}`} className="text-sm">
                    <span className="font-medium">+{source.contribution}</span> {source.title}
                  </div>
                ))}
              </div>
            ),
          },
          { header: "擅长领域", className: "min-w-56", cell: (record) => record.strongFields.join("、") },
          { header: "常见问题", className: "min-w-56", cell: (record) => record.commonIssues.join("、") },
          {
            header: "升降级记录",
            className: "min-w-56",
            cell: (record) => (
              <div className="flex min-w-48 flex-wrap gap-1.5">
                {record.rankHistory.map((item) => (
                  <Badge key={item} variant="outline">
                    {item}
                  </Badge>
                ))}
              </div>
            ),
          },
        ]}
      />

      <DataTable
        title="本地新增贡献记录"
        rows={localRecords}
        getRowKey={(record) => record.id}
        columns={[
          {
            header: "来源",
            className: "min-w-28",
            cell: () => <Badge variant="outline">本地新增</Badge>,
          },
          { header: "Agent", className: "min-w-32", cell: (record) => getOfficialName(record.officialId) },
          { header: "角色", className: "min-w-24", cell: (record) => record.role },
          { header: "任务", className: "min-w-64", cell: (record) => record.taskTitle },
          { header: "项目", className: "min-w-40", cell: (record) => getProjectName(record.projectId) },
          { header: "贡献", className: "min-w-24", cell: (record) => `+${record.contribution}` },
          { header: "原因", className: "min-w-96", cell: (record) => record.reason },
          { header: "时间", className: "min-w-40", cell: (record) => record.createdAt },
        ]}
      />
    </>
  )
}
