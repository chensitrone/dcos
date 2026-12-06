import { describe, expect, it } from "vitest";

import { DcosService } from "../src/service.js";
import { approvedDecision, FakeDcosApi, pendingDecision } from "./fixtures.js";

const clock = () => new Date("2026-08-05T08:00:00.000Z");

describe("DcosService controlled writes", () => {
  it("previews a decision before writing and uses an idempotent identifier", async () => {
    const api = new FakeDcosApi();
    const service = new DcosService(api, clock);
    const input = {
      projectId: "digital-court-os",
      title: "是否推进本地插件",
      body: "保持离线边界。",
      fromOfficialId: "secretariat",
      toOfficialId: "all",
      decisionType: "question" as const,
      idempotencyKey: "PLUGIN-DECISION-1",
      confirm: false,
    };

    const preview = await service.createDecision(input);

    expect(preview).toMatchObject({ preview: true, created: false, decisionId: "DECISION-PLUGIN-DECISION-1" });
    expect(api.createdItems).toHaveLength(0);

    const created = await service.createDecision({ ...input, confirm: true });
    expect(created).toMatchObject({ preview: false, created: true, decisionId: "DECISION-PLUGIN-DECISION-1" });
    expect(api.createdItems).toHaveLength(1);

    const repeated = await service.createDecision({ ...input, confirm: true });
    expect(repeated).toMatchObject({ created: false, idempotent: true });
    expect(api.createdItems).toHaveLength(1);
  });

  it("rejects an idempotency collision with different decision content", async () => {
    const api = new FakeDcosApi();
    const service = new DcosService(api, clock);
    const base = {
      projectId: "digital-court-os",
      title: "Original",
      body: "Original body",
      fromOfficialId: "secretariat",
      toOfficialId: "all",
      decisionType: "question" as const,
      idempotencyKey: "COLLISION-1",
      confirm: true,
    };
    await service.createDecision(base);

    await expect(service.createDecision({ ...base, title: "Different" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(api.createdItems).toHaveLength(1);
  });

  it("previews and submits a role opinion without duplicating the audit comment", async () => {
    const api = new FakeDcosApi();
    const service = new DcosService(api, clock);
    const input = {
      decisionId: pendingDecision.id,
      role: "御史台",
      stance: "risk" as const,
      opinion: "需要明确回滚条件。",
      idempotencyKey: "OPINION-1",
      confirm: false,
    };

    await expect(service.submitRoleOpinion(input)).resolves.toMatchObject({ preview: true, submitted: false });
    expect(api.submittedComments).toHaveLength(0);

    await expect(service.submitRoleOpinion({ ...input, confirm: true })).resolves.toMatchObject({
      preview: false,
      submitted: true,
    });
    expect(api.submittedComments).toHaveLength(1);

    await expect(service.submitRoleOpinion({ ...input, confirm: true })).resolves.toMatchObject({
      submitted: false,
      idempotent: true,
    });
    expect(api.submittedComments).toHaveLength(1);
  });

  it("fails closed when approval has no safe server route", async () => {
    const service = new DcosService(new FakeDcosApi(), clock);
    const input = {
      decisionId: pendingDecision.id,
      verdict: "approve" as const,
      rationale: "边界已核对。",
      confirmer: "中书令",
      idempotencyKey: "APPROVAL-1",
      confirm: false,
    };

    await expect(service.approveDecision(input)).resolves.toMatchObject({ preview: true, executable: false });
    await expect(service.approveDecision({ ...input, confirm: true })).rejects.toMatchObject({
      code: "APPROVAL_ROUTE_UNAVAILABLE",
    });
  });

  it("treats repeated matching approval as idempotent and opposite verdict as conflict", async () => {
    const service = new DcosService(new FakeDcosApi(), clock);
    const base = {
      decisionId: approvedDecision.id,
      rationale: "Already reviewed",
      confirmer: "御史台",
      idempotencyKey: "APPROVAL-EXISTING",
      confirm: true,
    };

    await expect(service.approveDecision({ ...base, verdict: "approve" })).resolves.toMatchObject({
      idempotent: true,
      approvalStatus: "approved",
    });
    await expect(service.approveDecision({ ...base, verdict: "reject" })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("blocks execution tasks for unapproved decisions before any write", async () => {
    const api = new FakeDcosApi();
    const service = new DcosService(api, clock);

    await expect(
      service.createExecutionTask({
        decisionId: pendingDecision.id,
        title: "不得创建",
        body: "决策尚未批准。",
        fromOfficialId: "secretariat",
        toOfficialId: "works",
        acceptanceCriteria: ["状态规则通过"],
        dependencies: [],
        idempotencyKey: "BLOCKED-TASK-1",
        confirm: true,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(api.createdItems).toHaveLength(0);
  });

  it("previews and creates one task for an approved decision", async () => {
    const api = new FakeDcosApi();
    const service = new DcosService(api, clock);
    const input = {
      decisionId: approvedDecision.id,
      title: "实施批准方案",
      body: "严格按批准边界执行。",
      fromOfficialId: "secretariat",
      toOfficialId: "works",
      acceptanceCriteria: ["测试通过", "审计可查"],
      dependencies: ["DECISION-APPROVED-1"],
      idempotencyKey: "EXECUTION-1",
      confirm: false,
    };

    await expect(service.createExecutionTask(input)).resolves.toMatchObject({
      preview: true,
      created: false,
      taskId: "TASK-EXECUTION-1",
    });
    await expect(service.createExecutionTask({ ...input, confirm: true })).resolves.toMatchObject({
      preview: false,
      created: true,
    });
    await expect(service.createExecutionTask({ ...input, confirm: true })).resolves.toMatchObject({
      created: false,
      idempotent: true,
    });
    expect(api.createdItems).toHaveLength(1);
  });
});
