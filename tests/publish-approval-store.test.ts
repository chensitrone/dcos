import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import {
  createPublishApprovalStore,
  PublishApprovalStoreError,
} from "@/lib/publish/approval-store"
import type {
  PublishApproval,
  PublishApprovalStoreFile,
  PublishGateEvent,
} from "@/lib/publish/approval-types"

const EMPTY_STORE: PublishApprovalStoreFile = {
  schemaVersion: 1,
  approvals: [],
  authorizations: [],
  events: [],
}

function event(id: string): PublishGateEvent {
  return {
    id,
    approvalId: "PUB-APPROVAL-1",
    type: "approval.requested",
    actor: "dcos-operator",
    at: "2026-08-03T01:00:00.000Z",
  }
}

function approval(status: unknown): Record<string, unknown> {
  const valid: PublishApproval = {
    id: "PUB-APPROVAL-1",
    taskId: "DCOS-SAU-GATE-1",
    status: "pending_review",
    platform: "xiaohongshu",
    contentType: "note",
    accountAlias: "me-oriental-main",
    fingerprint: "PUB-XHS-NOTE-fingerprint",
    snapshot: {
      title: "新品",
      note: "新品正文",
      images: ["C:\\fixtures\\dish.jpg"],
      tags: ["新品"],
      imageChecks: [
        {
          path: "C:\\fixtures\\dish.jpg",
          size: 1024,
          modifiedAtMs: 123456789,
        },
      ],
    },
    requestedBy: "dcos-operator",
    requestedAt: "2026-08-03T01:00:00.000Z",
  }

  return { ...valid, status }
}

describe("publish approval Store", () => {
  let testDir: string
  let filePath: string
  let backupDir: string

  beforeEach(async () => {
    testDir = await mkdtemp(path.join(tmpdir(), "dcos-publish-approval-store-"))
    filePath = path.join(testDir, "publish_approvals.json")
    backupDir = path.join(testDir, "backups")
  })

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true })
  })

  async function writeStore(value: unknown) {
    await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8")
  }

  function repository() {
    return createPublishApprovalStore({ filePath, backupDir })
  }

  it("reads a valid schemaVersion 1 Store", async () => {
    await writeStore(EMPTY_STORE)

    const value = await repository().read()

    expect(value).toEqual(EMPTY_STORE)
    expect(value.approvals).toEqual([])
    expect(value.authorizations).toEqual([])
    expect(value.events).toEqual([])
  })

  it("rejects malformed JSON without replacing the source file", async () => {
    await writeFile(filePath, "{broken", "utf8")
    const beforeRaw = await readFile(filePath, "utf8")

    await expect(repository().read()).rejects.toBeInstanceOf(PublishApprovalStoreError)
    expect(await readFile(filePath, "utf8")).toBe(beforeRaw)
    await expect(stat(backupDir)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it.each([
    ["unsupported schema", { ...EMPTY_STORE, schemaVersion: 2 }],
    [
      "illegal approval status",
      { ...EMPTY_STORE, approvals: [approval("done")] },
    ],
  ])("rejects %s without replacing the source file", async (_caseName, invalidStore) => {
    await writeStore(invalidStore)
    const beforeRaw = await readFile(filePath, "utf8")

    await expect(repository().read()).rejects.toBeInstanceOf(PublishApprovalStoreError)
    expect(await readFile(filePath, "utf8")).toBe(beforeRaw)
  })

  it("creates a backup before atomic replacement", async () => {
    await writeStore(EMPTY_STORE)

    const result = await repository().update((current) => ({
      next: { ...current, events: [event("PUB-EVT-1")] },
      result: "saved",
    }))

    expect(result).toBe("saved")
    const current = JSON.parse(await readFile(filePath, "utf8")) as PublishApprovalStoreFile
    expect(current.events.map(({ id }) => id)).toEqual(["PUB-EVT-1"])
    const backups = await readdir(backupDir)
    expect(backups).toHaveLength(1)
    expect(backups[0]).toMatch(/^publish-approvals-.+\.json$/)
    expect(JSON.parse(await readFile(path.join(backupDir, backups[0]), "utf8"))).toEqual(EMPTY_STORE)
    await expect(stat(`${filePath}.tmp`)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("retains the current snapshot when backupKeep is one", async () => {
    await writeStore(EMPTY_STORE)
    await mkdir(backupDir)
    const misleadingBackup = path.join(
      backupDir,
      "publish-approvals-9999-12-31T23-59-59-999Z.json",
    )
    await writeFile(misleadingBackup, '{"old":true}\n', "utf8")
    const futureMtime = new Date("2099-12-31T23:59:59.999Z")
    await utimes(misleadingBackup, futureMtime, futureMtime)
    const store = createPublishApprovalStore({ filePath, backupDir, backupKeep: 1 })

    await store.update((current) => ({
      next: { ...current, events: [event("PUB-EVT-CURRENT")] },
      result: "saved",
    }))

    const backups = await readdir(backupDir)
    expect(backups).toHaveLength(1)
    expect(backups[0]).not.toBe(path.basename(misleadingBackup))
    expect(JSON.parse(await readFile(path.join(backupDir, backups[0]), "utf8"))).toEqual(EMPTY_STORE)
  })

  it("serializes concurrent updates", async () => {
    await writeStore(EMPTY_STORE)
    const store = repository()

    const results = await Promise.all(
      ["PUB-EVT-A", "PUB-EVT-B"].map((id) =>
        store.update((current) => ({
          next: { ...current, events: [...current.events, event(id)] },
          result: id,
        })),
      ),
    )

    expect(results.sort()).toEqual(["PUB-EVT-A", "PUB-EVT-B"])
    const current = JSON.parse(await readFile(filePath, "utf8")) as PublishApprovalStoreFile
    expect(current.events.map(({ id }) => id).sort()).toEqual(["PUB-EVT-A", "PUB-EVT-B"])
    expect(await readdir(backupDir)).toHaveLength(2)
  })

  it("continues queued updates after a mutator failure", async () => {
    await writeStore(EMPTY_STORE)
    const store = repository()

    await expect(
      store.update(() => {
        throw new Error("planned mutator failure")
      }),
    ).rejects.toThrow("planned mutator failure")

    const result = await store.update((current) => ({
      next: { ...current, events: [event("PUB-EVT-AFTER-FAILURE")] },
      result: "recovered",
    }))

    expect(result).toBe("recovered")
    expect((await store.read()).events.map(({ id }) => id)).toEqual([
      "PUB-EVT-AFTER-FAILURE",
    ])
  })

  it("skips IO for an idempotent no-write result", async () => {
    await writeStore(EMPTY_STORE)
    const beforeRaw = await readFile(filePath, "utf8")
    const beforeMtime = (await stat(filePath)).mtimeMs

    const result = await repository().update(() => ({ result: "reused" }))

    expect(result).toBe("reused")
    expect(await readFile(filePath, "utf8")).toBe(beforeRaw)
    expect((await stat(filePath)).mtimeMs).toBe(beforeMtime)
    await expect(stat(backupDir)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("isolates no-write mutations from disk and later reads", async () => {
    await writeStore(EMPTY_STORE)
    const beforeRaw = await readFile(filePath, "utf8")
    const beforeMtime = (await stat(filePath)).mtimeMs
    const store = repository()

    const result = await store.update((current) => {
      current.events.push(event("PUB-EVT-NOT-WRITTEN"))
      return { result: "discarded" }
    })

    expect(result).toBe("discarded")
    expect(await readFile(filePath, "utf8")).toBe(beforeRaw)
    expect((await stat(filePath)).mtimeMs).toBe(beforeMtime)
    expect(await store.read()).toEqual(EMPTY_STORE)
    await expect(stat(backupDir)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("keeps the main file unchanged when backup creation fails", async () => {
    await writeStore(EMPTY_STORE)
    const beforeRaw = await readFile(filePath, "utf8")
    await writeFile(backupDir, "not a directory", "utf8")
    const store = repository()

    await expect(
      store.update((current) => ({
        next: { ...current, events: [event("PUB-EVT-BLOCKED")] },
        result: "must-not-save",
      })),
    ).rejects.toBeInstanceOf(PublishApprovalStoreError)

    expect(await readFile(filePath, "utf8")).toBe(beforeRaw)
    await expect(stat(`${filePath}.tmp`)).rejects.toMatchObject({ code: "ENOENT" })

    await rename(backupDir, path.join(testDir, "blocked-backup-marker"))
    await mkdir(backupDir)
    const recovery = await store.update((current) => ({
      next: { ...current, events: [event("PUB-EVT-AFTER-WRITE-FAILURE")] },
      result: "recovered",
    }))
    expect(recovery).toBe("recovered")
    expect((await store.read()).events.map(({ id }) => id)).toEqual([
      "PUB-EVT-AFTER-WRITE-FAILURE",
    ])
  })

  it.each([0, -1, 1.5, Number.NaN])(
    "rejects invalid backupKeep %s before IO",
    (backupKeep) => {
      expect(() => createPublishApprovalStore({ filePath, backupDir, backupKeep })).toThrow(
        PublishApprovalStoreError,
      )
    },
  )
})
