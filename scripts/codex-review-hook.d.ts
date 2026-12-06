export type TaskContext = {
  schemaVersion: 1
  taskId: string
  projectId: string
}

export type ReadyMarker = {
  schemaVersion: 1
  taskId: string
  headCommit: string
}

export function parseTaskContext(prompt: string): TaskContext | null

export function parseReadyMarker(message: string): ReadyMarker | null

export function sanitizeMessage(value: unknown, apiKey?: string): string

export function runHook(
  mode: "user-prompt" | "stop",
  input: Record<string, unknown>,
  env: Record<string, string | undefined>,
  fetchImpl: (
    url: string,
    init: { method: string; headers: Record<string, string>; body: string },
  ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>,
): Promise<Record<string, unknown>>
