"use client"

import type { AgentExecutionResult, AgentRunResult, LocalMeritRecord, LocalRuleRecord, LocalTaskReview, Task, TaskRating } from "@/lib/types"
import type { PublishDryRunResult } from "@/lib/publish/types"

const keys = {
  tasks: "digital-court:tasks",
  meritRecords: "digital-court:merit-records",
  reviews: "digital-court:reviews",
  rules: "digital-court:rules",
  executionResults: "digital-court:execution-results",
  agentRunResults: "digital-court:agent-run-results",
  ratings: "digital-court:task-ratings",
  publishRecords: "digital-court:publish-records",
} as const

function readJson<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") {
    return fallback
  }

  try {
    const raw = window.localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

function writeJson<T>(key: string, value: T) {
  if (typeof window === "undefined") {
    return
  }

  window.localStorage.setItem(key, JSON.stringify(value))
}

export function getLocalTasks() {
  return readJson<Task[]>(keys.tasks, [])
}

export function saveLocalTasks(tasks: Task[]) {
  writeJson(keys.tasks, tasks)
}

export function getLocalMeritRecords() {
  return readJson<LocalMeritRecord[]>(keys.meritRecords, [])
}

export function saveLocalMeritRecords(records: LocalMeritRecord[]) {
  writeJson(keys.meritRecords, records)
}

export function getLocalReviews() {
  return readJson<LocalTaskReview[]>(keys.reviews, [])
}

export function saveLocalReviews(reviews: LocalTaskReview[]) {
  writeJson(keys.reviews, reviews)
}

export function getLocalRules() {
  return readJson<LocalRuleRecord[]>(keys.rules, [])
}

export function saveLocalRules(rules: LocalRuleRecord[]) {
  writeJson(keys.rules, rules)
}

export function getLocalExecutionResults() {
  return readJson<AgentExecutionResult[]>(keys.executionResults, [])
}

export function saveLocalExecutionResults(results: AgentExecutionResult[]) {
  writeJson(keys.executionResults, results)
}

export function getLocalAgentRunResults() {
  return readJson<AgentRunResult[]>(keys.agentRunResults, [])
}

export function saveLocalAgentRunResults(results: AgentRunResult[]) {
  writeJson(keys.agentRunResults, results)
}

export function getTaskRatings() {
  return readJson<TaskRating[]>(keys.ratings, [])
}

export function saveTaskRating(rating: TaskRating) {
  const existing = getTaskRatings().filter((r) => r.taskId !== rating.taskId)
  writeJson(keys.ratings, [...existing, rating])
}

export function getTaskRating(taskId: string): number | undefined {
  return getTaskRatings().find((r) => r.taskId === taskId)?.score
}

export function getLocalPublishRecords() {
  return readJson<PublishDryRunResult[]>(keys.publishRecords, [])
}

export function saveLocalPublishRecords(records: PublishDryRunResult[]) {
  if (typeof window === "undefined") return false

  try {
    window.localStorage.setItem(keys.publishRecords, JSON.stringify(records))
    return true
  } catch {
    return false
  }
}

export const localStorageKeys = keys
