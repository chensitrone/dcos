import "server-only"

import decisions from "@/data/decision_log.json"
import agentProfiles from "@/data/agent_profiles.json"
import agentRuntime from "@/data/agent_runtime.json"
import merit from "@/data/merit_book.json"
import officials from "@/data/officials.json"
import projectStates from "@/data/project_states.json"
import rules from "@/data/rules.json"
import taskReviews from "@/data/task_reviews.json"
import projects from "@/data/projects.json"
import tasks from "@/data/tasks.json"
import type { AgentProfile, AgentRuntime, DecisionLog, MeritRecord, Official, Project, ProjectState, RuleRecord, Task, TaskReview } from "@/lib/types"

/**
 * @file 服务端种子数据聚合（server-only）。
 *
 * 客户端组件需要 id→名称展示时用 `@/lib/lookup`，不要引用本模块：这里聚合
 * 全部种子 JSON，客户端引用会把 agent_profiles / task_reviews 等一并打进
 * 浏览器 bundle。
 *
 * court_board 是运行态数据，不在此处静态导入——见 `@/lib/court-board-store`。
 */

export const getProjects = () => projects as Project[]
export const getOfficials = () => officials as Official[]
export const getTasks = () => tasks as Task[]
export const getDecisionLog = () => decisions as DecisionLog[]
export const getAgentProfiles = () => agentProfiles as AgentProfile[]
export const getAgentRuntime = () => agentRuntime as AgentRuntime[]
export const getMeritBook = () => merit as MeritRecord[]
export const getProjectStates = () => projectStates as ProjectState[]
export const getTaskReviews = () => taskReviews as TaskReview[]
export const getRules = () => rules as RuleRecord[]

export function getOfficialById(officialId: string) {
  return getOfficials().find((official) => official.id === officialId)
}

export function getAgentProfileByOfficialId(officialId: string) {
  return getAgentProfiles().find((profile) => profile.officialId === officialId)
}

export function getAgentRuntimeByOfficialId(officialId: string) {
  return getAgentRuntime().find((runtime) => runtime.officialId === officialId)
}

export function getProjectName(projectId: string) {
  return getProjects().find((project) => project.id === projectId)?.name ?? projectId
}

export function getOfficialName(officialId: string) {
  return getOfficials().find((official) => official.id === officialId)?.name ?? officialId
}

export function getTaskById(taskId: string) {
  return getTasks().find((task) => task.id === taskId)
}

export function getTaskTitle(taskId: string) {
  return getTaskById(taskId)?.title ?? taskId
}
