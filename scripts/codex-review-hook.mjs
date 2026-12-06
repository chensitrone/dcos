#!/usr/bin/env node

import { readFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"

export const TASK_CONTEXT_MARKER = "DCOS_TASK_CONTEXT_V1"
export const READY_MARKER = "DCOS_HANDOFF_READY_V1"

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const READY_PATTERN = new RegExp(
  `^${READY_MARKER}\\s+taskId=([A-Za-z0-9][A-Za-z0-9._-]{0,99})\\s+headCommit=([0-9a-fA-F]{40})$`,
)
const FORBIDDEN_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/
const MAX_MESSAGE_LENGTH = 500

export function parseTaskContext(prompt) {
  if (typeof prompt !== "string" || FORBIDDEN_CHARS.test(prompt)) return null
  const lines = prompt.split(/\r?\n/)
  const markerCount = lines.filter((line) => line.trim() === TASK_CONTEXT_MARKER).length
  if (markerCount !== 1) return null

  const taskIdLine = lines.find((line) => line.trimStart().startsWith("taskId:"))
  const projectIdLine = lines.find((line) => line.trimStart().startsWith("projectId:"))
  if (!taskIdLine || !projectIdLine) return null

  const taskId = taskIdLine.slice(taskIdLine.indexOf("taskId:") + "taskId:".length).trim()
  const projectId = projectIdLine.slice(projectIdLine.indexOf("projectId:") + "projectId:".length).trim()
  if (!ID_PATTERN.test(taskId) || !ID_PATTERN.test(projectId)) return null
  return { schemaVersion: 1, taskId, projectId }
}

export function parseReadyMarker(message) {
  if (typeof message !== "string" || FORBIDDEN_CHARS.test(message)) return null
  const lines = message.split(/\r?\n/)
  const markerLines = lines
    .map((line) => line.trim())
    .filter((line) => line.startsWith(READY_MARKER) && READY_PATTERN.test(line))
  if (markerLines.length !== 1) return null

  const match = READY_PATTERN.exec(markerLines[0])
  if (!match) return null
  return { schemaVersion: 1, taskId: match[1], headCommit: match[2].toLowerCase() }
}

export function sanitizeMessage(value, apiKey) {
  let text = String(value ?? "")
    .replace(FORBIDDEN_CHARS, "")
    .trim()
  if (text.length > MAX_MESSAGE_LENGTH) text = `${text.slice(0, MAX_MESSAGE_LENGTH)}…`
  if (apiKey && text.includes(apiKey)) text = text.split(apiKey).join("[REDACTED]")
  return text
}

async function loadDcosEnv(root) {
  const values = {}
  try {
    const raw = await readFile(path.join(root, ".env.local"), "utf8")
    for (const line of raw.split(/\r?\n/)) {
      const match = /^\s*(DCOS_API_KEY|DCOS_BASE_URL)\s*=\s*(.*?)\s*$/.exec(line)
      if (!match) continue
      values[match[1]] = match[2].replace(/^["']|["']$/g, "")
    }
  } catch {
    // .env.local 缺失时仅依赖进程环境变量。
  }
  return values
}

async function postJson(fetchImpl, baseUrl, pathname, body, apiKey) {
  const response = await fetchImpl(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-dcos-api-key": apiKey ?? "",
    },
    body: JSON.stringify(body),
  })
  const payload = await response.json().catch(() => null)
  return { ok: response.ok, status: response.status, payload }
}

export async function runHook(mode, input, env, fetchImpl) {
  const sessionId = typeof input?.session_id === "string" ? input.session_id : ""
  const cwd = typeof input?.cwd === "string" ? input.cwd : ""
  const fileEnv = await loadDcosEnv(cwd)
  const apiKey = env.DCOS_API_KEY ?? fileEnv.DCOS_API_KEY ?? ""
  const baseUrl = (env.DCOS_BASE_URL ?? fileEnv.DCOS_BASE_URL ?? "http://127.0.0.1:3000").replace(/\/+$/, "")

  if (mode === "user-prompt") {
    const prompt = typeof input?.prompt === "string" ? input.prompt : ""
    const context = parseTaskContext(prompt)
    if (!context) return { suppressOutput: true }
    if (!sessionId || !cwd) {
      return { decision: "block", suppressOutput: false, message: "缺少 session_id 或 cwd，无法绑定 DCOS 任务上下文。" }
    }
    if (!apiKey) {
      return { decision: "block", suppressOutput: false, message: "缺少 DCOS_API_KEY，无法绑定 DCOS 任务上下文。" }
    }
    try {
      const result = await postJson(fetchImpl, baseUrl, "/api/court-board/review-context", {
        sessionId,
        taskId: context.taskId,
        projectId: context.projectId,
        cwd,
      }, apiKey)
      if (!result.ok || !result.payload?.context) {
        return {
          decision: "block",
          suppressOutput: false,
          message: sanitizeMessage(`DCOS 任务上下文绑定失败：${result.payload?.error ?? result.status}`, apiKey),
        }
      }
      return {
        suppressOutput: true,
        additionalContext: `已绑定 DCOS 任务 ${context.taskId}（baseCommit ${String(result.payload.context.baseCommit ?? "").slice(0, 8)}）。`,
      }
    } catch (error) {
      return {
        decision: "block",
        suppressOutput: false,
        message: sanitizeMessage(`DCOS 任务上下文绑定服务不可达：${error instanceof Error ? error.message : "网络错误"}`, apiKey),
      }
    }
  }

  if (mode === "stop") {
    const message = typeof input?.last_assistant_message === "string" ? input.last_assistant_message : ""
    const ready = parseReadyMarker(message)
    if (!ready) return { continue: true, suppressOutput: true }

    const contextBlock = parseTaskContext(message)
    if (contextBlock && contextBlock.taskId !== ready.taskId) {
      return {
        decision: "block",
        suppressOutput: false,
        message: "READY 标记与任务上下文 taskId 不一致，拒绝交审。",
      }
    }
    if (input?.stop_hook_active === true) {
      return {
        decision: "block",
        suppressOutput: false,
        message: "交审此前已失败且 stop_hook_active=true；请人工处理，不要自动重试。",
      }
    }
    if (!sessionId) {
      return { decision: "block", suppressOutput: false, message: "缺少 session_id，无法交审。" }
    }
    if (!apiKey) {
      return { decision: "block", suppressOutput: false, message: "缺少 DCOS_API_KEY，无法交审。" }
    }

    try {
      const readyResult = await postJson(fetchImpl, baseUrl, "/api/court-board/review-ready", {
        sessionId,
        taskId: ready.taskId,
        headCommit: ready.headCommit,
      }, apiKey)
      const snapshotId = readyResult.payload?.handoff?.snapshotId
      if (!readyResult.ok || typeof snapshotId !== "string") {
        return {
          decision: "block",
          suppressOutput: false,
          message: sanitizeMessage(`交审快照生成失败：${readyResult.payload?.error ?? readyResult.status}`, apiKey),
        }
      }

      const handoffResult = await postJson(fetchImpl, baseUrl, "/api/court-board/review-handoff", {
        taskId: ready.taskId,
        sessionId,
        snapshotId,
      }, apiKey)
      if (!handoffResult.ok || !handoffResult.payload?.item) {
        return {
          decision: "block",
          suppressOutput: false,
          message: sanitizeMessage(`交审上板失败：${handoffResult.payload?.error ?? handoffResult.status}`, apiKey),
        }
      }
      return {
        continue: true,
        suppressOutput: true,
        message: `已提交 DCOS 交审 ${snapshotId}（${handoffResult.payload.item.status}）。`,
      }
    } catch (error) {
      return {
        decision: "block",
        suppressOutput: false,
        message: sanitizeMessage(`交审服务不可达：${error instanceof Error ? error.message : "网络错误"}`, apiKey),
      }
    }
  }

  return { continue: true, suppressOutput: true }
}

async function main() {
  const mode = process.argv[2]
  if (mode !== "user-prompt" && mode !== "stop") {
    process.stderr.write("usage: node codex-review-hook.mjs <user-prompt|stop>\n")
    process.exit(2)
  }

  let raw = ""
  for await (const chunk of process.stdin) raw += chunk
  let input = {}
  try {
    input = JSON.parse(raw)
  } catch {
    input = {}
  }

  const result = await runHook(mode, input, process.env, globalThis.fetch)
  process.stdout.write(`${JSON.stringify(result)}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main()
}
