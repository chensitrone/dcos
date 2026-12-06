import { describe, expect, it } from "vitest";

import { DcosService } from "../src/service.js";
import { approvedDecision, FakeDcosApi, pendingDecision } from "./fixtures.js";

describe("DcosService read operations", () => {
  it("lists stable project summaries", async () => {
    const service = new DcosService(new FakeDcosApi());

    const result = await service.listProjects();

    expect(result).toEqual([
      expect.objectContaining({
        projectId: "digital-court-os",
        project: "DCOS",
        itemCount: 3,
        decisionCount: 2,
        openTaskCount: 1,
      }),
    ]);
  });

  it("gets a project and reports a missing project", async () => {
    const service = new DcosService(new FakeDcosApi());

    await expect(service.getProject("digital-court-os")).resolves.toEqual(
      expect.objectContaining({ decisionIds: [pendingDecision.id, approvedDecision.id] }),
    );
    await expect(service.getProject("missing-project")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("lists decisions with deterministic filtering and rejects unsupported status", async () => {
    const service = new DcosService(new FakeDcosApi());

    await expect(service.listDecisions({ status: "pending" })).resolves.toEqual([
      expect.objectContaining({ id: pendingDecision.id, approvalStatus: "pending" }),
    ]);
    await expect(
      service.listDecisions({ status: "not-a-status" as "pending" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("gets a decision and rejects a task id", async () => {
    const service = new DcosService(new FakeDcosApi());

    await expect(service.getDecision(approvedDecision.id)).resolves.toEqual(
      expect.objectContaining({ id: approvedDecision.id, approvalStatus: "approved" }),
    );
    await expect(service.getDecision("TASK-EXISTING-1")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("sorts audit events stably when timestamps collide", async () => {
    const sameTime = "2026-08-01T09:00:00+08:00";
    const api = new FakeDcosApi([
      {
        ...pendingDecision,
        createdAt: sameTime,
        updatedAt: sameTime,
        comments: [
          { ts: sameTime, role: "critic", type: "提醒", body: "first" },
          { ts: sameTime, role: "observer", type: "建议", body: "second" },
        ],
      },
    ]);
    const service = new DcosService(api);

    const first = await service.getAuditTimeline({ decisionId: pendingDecision.id });
    const second = await service.getAuditTimeline({ decisionId: pendingDecision.id });

    expect(first).toEqual(second);
    expect(first.map((event) => event.eventId)).toEqual([
      `${pendingDecision.id}:created`,
      `${pendingDecision.id}:comment:0`,
      `${pendingDecision.id}:comment:1`,
      `${pendingDecision.id}:updated`,
    ]);
  });

  it("requires exactly one valid audit scope", async () => {
    const service = new DcosService(new FakeDcosApi());

    await expect(service.getAuditTimeline({})).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      service.getAuditTimeline({ projectId: "digital-court-os", decisionId: pendingDecision.id }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(service.getAuditTimeline({ decisionId: "missing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
