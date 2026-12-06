import officials from "@/data/officials.json"
import projects from "@/data/projects.json"
import tasks from "@/data/tasks.json"

import type { Official, Project, Task } from "@/lib/types"

/**
 * @file 客户端安全的 id→名称查询。
 *
 * `lib/data.ts` 是服务端专用（import "server-only"）：它聚合全部 11 份种子
 * JSON，客户端组件引用会把 agent_profiles、task_reviews 等一并打进浏览器
 * bundle。客户端只需要把 id 显示成人类可读的名字，所以这里只挂三份小种子
 * 数据，并且只暴露查名函数、不暴露整表。
 */

const officialNameById = new Map((officials as Official[]).map((official) => [official.id, official.name]))
const projectNameById = new Map((projects as Project[]).map((project) => [project.id, project.name]))
const taskTitleById = new Map((tasks as Task[]).map((task) => [task.id, task.title]))

export function getOfficialName(officialId: string) {
  return officialNameById.get(officialId) ?? officialId
}

export function getProjectName(projectId: string) {
  return projectNameById.get(projectId) ?? projectId
}

export function getTaskTitle(taskId: string) {
  return taskTitleById.get(taskId) ?? taskId
}

/** projects.json 体积小（约 3.5KB）且 /projects 是纯客户端页，整表放行。 */
export function getProjectsForClient() {
  return projects as Project[]
}
