import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineeringWorkflowCoordinator } from "../../../src/orchestration/engineering-coordinator";
import { ENGINEERING_WORKFLOW_DEFINITION } from "../../../src/orchestration/engineering-workflow";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import { registerAllDevguardAgents } from "../../../src/orchestration/agent-definitions";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteApprovalStore } from "../../../src/orchestration/persistence/sqlite-approval-store";
import { WorkflowExecutionOrchestrator } from "../../../src/orchestration/workflow-execution-orchestrator";
import { AgentExecutionAdapter } from "../../../src/orchestration/agent-execution-adapter";
import { FakeAgentExecutionBackend } from "../../../src/orchestration/execution/fake-agent-execution-backend";
import { WorkflowStateSchema } from "../../../src/orchestration/contracts/workflow";

describe("EngineeringWorkflowCoordinator SQLite integration", () => {
  let directory: string;
  let databasePath: string;
  let coordinator: OrchestrationTransactionCoordinator;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "devguard-engineering-coordinator-"));
    databasePath = join(directory, "workflow.db");
    coordinator = new OrchestrationTransactionCoordinator(databasePath);
  });

  afterEach(() => {
    coordinator.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function createHarness() {
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const backend = new FakeAgentExecutionBackend(() => ({
      outcome: "succeeded",
      output: { ok: true },
    }));
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const approvals = new SqliteApprovalStore(coordinator.rawDatabase());
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator,
      adapter,
      coordinator,
      backends: new Map(),
      approvalStore: approvals,
      approvalFactory: (_workflowRunId, stepId) => `approval-${stepId}`,
      clock: () => "2026-01-01T00:00:00Z",
    });
    return { engineering, approvals };
  }

  it("creates, pauses, reconstructs and resumes after persisted approval", () => {
    const { engineering, approvals } = createHarness();
    engineering.createWorkflow({
      workflowRunId: "run-1",
      definition: ENGINEERING_WORKFLOW_DEFINITION,
      state: WorkflowStateSchema.parse({
        workflowId: ENGINEERING_WORKFLOW_DEFINITION.id,
        workflowRunId: "run-1",
        status: "running",
        currentStepId: null,
        nextStepId: "requirements",
        completedStepIds: [],
        stepStates: ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => ({
          stepId: step.id,
          status: "pending",
          attemptCount: 0,
        })),
        pendingApprovalId: null,
        startedAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      }),
    });

    const approvalId = engineering.requestPlanningApproval(
      "run-1",
      "manager-plan",
      { expiresAt: "2026-01-02T00:00:00Z" },
    );
    expect(approvalId).toBe("approval-manager-plan");
    expect(engineering.reconstruct("run-1")).toMatchObject({
      status: "awaiting_approval",
      nextStepId: "requirements",
    });
    expect(() => engineering.requestPlanningApproval(
      "run-1",
      "manager-plan",
      { expiresAt: "2026-01-02T00:00:00Z" },
    )).not.toThrow();

    approvals.decide({
      approvalId,
      outcome: "approved",
      decidedBy: "human",
      decidedAt: "2026-01-01T00:01:00Z",
    });
    engineering.resumeAfterApproval("run-1", approvalId);
    expect(engineering.reconstruct("run-1")).toMatchObject({
      status: "running",
      nextStepId: "requirements",
    });
  });

  it("rejects rejected approval resume", () => {
    const { engineering, approvals } = createHarness();
    engineering.createWorkflow({
      workflowRunId: "run-2",
      definition: ENGINEERING_WORKFLOW_DEFINITION,
      state: WorkflowStateSchema.parse({
        workflowId: ENGINEERING_WORKFLOW_DEFINITION.id,
        workflowRunId: "run-2",
        status: "running",
        currentStepId: null,
        nextStepId: "requirements",
        completedStepIds: [],
        stepStates: ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => ({
          stepId: step.id,
          status: "pending",
          attemptCount: 0,
        })),
        pendingApprovalId: null,
        startedAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      }),
    });
    const approvalId = engineering.requestPlanningApproval(
      "run-2",
      "manager-plan",
      { expiresAt: "2026-01-02T00:00:00Z" },
    );
    approvals.decide({
      approvalId,
      outcome: "rejected",
      decidedBy: "human",
      decidedAt: "2026-01-01T00:01:00Z",
    });
    expect(() => engineering.resumeAfterApproval("run-2", approvalId)).toThrow(/rejected/);
  });
});
