import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteWorkflowStore } from "../../../src/orchestration/persistence/sqlite-store";
import {
  ApprovalExpiredError,
  ApprovalNotFoundError,
  ApprovalAlreadyDecidedError,
  SqliteApprovalStore,
} from "../../../src/orchestration/persistence/sqlite-approval-store";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../../../src/orchestration/contracts/workflow";

const definition = WorkflowDefinitionSchema.parse({
  id: "approval-workflow",
  name: "Approval Workflow",
  version: "1.0.0",
  steps: [{ id: "plan", name: "Plan", agentId: "engineering-manager", dependencies: [] }],
});

function makeState(workflowRunId: string) {
  return WorkflowStateSchema.parse({
    workflowId: "approval-workflow",
    workflowRunId,
    status: "running",
    currentStepId: null,
    nextStepId: "plan",
    completedStepIds: [],
    stepStates: [{ stepId: "plan", status: "pending", attemptCount: 0 }],
    pendingApprovalId: null,
    startedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  });
}

describe("SQLite approval persistence", () => {
  let directory: string;
  let databasePath: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "devguard-approval-store-"));
    databasePath = join(directory, "workflow.db");
    const store = new SqliteWorkflowStore(databasePath);
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState("run-1"),
    });
    store.close();
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("persists approvals across reopen", () => {
    const database = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    const approvals = new SqliteApprovalStore(database);
    approvals.request({
      approvalId: "approval-1",
      workflowRunId: "run-1",
      stepId: "plan",
      reason: "Proceed",
      requestedBy: "manager",
      requestedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2026-01-02T00:00:00Z",
    });
    database.close();

    const reopened = new DatabaseSync(databasePath);
    expect(new SqliteApprovalStore(reopened).get("approval-1")).toMatchObject({
      approvalId: "approval-1",
      outcome: "pending",
    });
    reopened.close();
  });

  it("rejects unknown requests and duplicate decisions", () => {
    const database = new DatabaseSync(databasePath);
    const approvals = new SqliteApprovalStore(database);
    expect(() => approvals.decide({
      approvalId: "missing",
      outcome: "approved",
      decidedBy: "human",
      decidedAt: "2026-01-01T00:01:00Z",
    })).toThrow(ApprovalNotFoundError);
    approvals.request({
      approvalId: "approval-1",
      workflowRunId: "run-1",
      stepId: "plan",
      reason: "Proceed",
      requestedBy: "manager",
      requestedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2026-01-02T00:00:00Z",
    });
    approvals.decide({
      approvalId: "approval-1",
      outcome: "approved",
      decidedBy: "human",
      decidedAt: "2026-01-01T00:01:00Z",
    });
    expect(() => approvals.decide({
      approvalId: "approval-1",
      outcome: "rejected",
      decidedBy: "human",
      decidedAt: "2026-01-01T00:02:00Z",
    })).toThrow(ApprovalAlreadyDecidedError);
    database.close();
  });

  it("rejects decisions for expired requests", () => {
    const database = new DatabaseSync(databasePath);
    const approvals = new SqliteApprovalStore(database);
    approvals.request({
      approvalId: "approval-expired",
      workflowRunId: "run-1",
      stepId: "plan",
      reason: "Proceed",
      requestedBy: "manager",
      requestedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2026-01-01T00:30:00Z",
    });
    expect(() => approvals.decide({
      approvalId: "approval-expired",
      outcome: "approved",
      decidedBy: "human",
      decidedAt: "2026-01-01T00:31:00Z",
    })).toThrow(ApprovalExpiredError);
    database.close();
  });

  it("supports cancellation and explicit expiration", () => {
    const database = new DatabaseSync(databasePath);
    const approvals = new SqliteApprovalStore(database);
    approvals.request({
      approvalId: "approval-cancel",
      workflowRunId: "run-1",
      stepId: "plan",
      reason: "Proceed",
      requestedBy: "manager",
      requestedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2026-01-02T00:00:00Z",
    });
    expect(approvals.decide({
      approvalId: "approval-cancel",
      outcome: "cancelled",
      decidedBy: "human",
      decidedAt: "2026-01-01T00:01:00Z",
    }).outcome).toBe("cancelled");

    approvals.request({
      approvalId: "approval-expire",
      workflowRunId: "run-1",
      stepId: "plan",
      reason: "Proceed",
      requestedBy: "manager",
      requestedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2026-01-02T00:00:00Z",
    });
    expect(approvals.expire("approval-expire", "2026-01-03T00:00:00Z").outcome).toBe("expired");
    database.close();
  });

  it("allows only one concurrent decision", () => {
    const first = new DatabaseSync(databasePath);
    const second = new DatabaseSync(databasePath);
    new SqliteApprovalStore(first).request({
      approvalId: "approval-race",
      workflowRunId: "run-1",
      stepId: "plan",
      reason: "Proceed",
      requestedBy: "manager",
      requestedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2026-01-02T00:00:00Z",
    });
    const decision = {
      approvalId: "approval-race",
      decidedBy: "human",
      decidedAt: "2026-01-01T00:01:00Z",
    };
    const firstResult = new SqliteApprovalStore(first).decide({ ...decision, outcome: "approved" });
    expect(firstResult.outcome).toBe("approved");
    expect(() => new SqliteApprovalStore(second).decide({ ...decision, outcome: "rejected" }))
      .toThrow(ApprovalAlreadyDecidedError);
    first.close();
    second.close();
  });
});
