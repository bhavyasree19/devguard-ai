import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import { registerAllDevguardAgents, DEVELOPER_AGENT_ID } from "../../../src/orchestration/agent-definitions";
import { ENGINEERING_WORKFLOW_DEFINITION } from "../../../src/orchestration/engineering-workflow";
import { WorkflowStateSchema } from "../../../src/orchestration/contracts/workflow";
import { EngineeringWorkflowCoordinator } from "../../../src/orchestration/engineering-coordinator";
import { AgentExecutionAdapter } from "../../../src/orchestration/agent-execution-adapter";
import { FakeAgentExecutionBackend } from "../../../src/orchestration/execution/fake-agent-execution-backend";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteApprovalStore } from "../../../src/orchestration/persistence/sqlite-approval-store";
import { SqliteExecutionStore } from "../../../src/orchestration/persistence/sqlite-execution-store";
import { WorkflowExecutionOrchestrator } from "../../../src/orchestration/workflow-execution-orchestrator";
import type { AgentExecutionBackend } from "../../../src/orchestration/execution/agent-execution-backend";

const omegaMocks = vi.hoisted(() => ({
  agent: vi.fn((options: Record<string, unknown>) => ({ spec: options, tools: options.tools ?? [] })),
  runAgent: vi.fn(),
}));

vi.mock("@future-agi/omega-sdk", async () => {
  const actual = await vi.importActual<typeof import("@future-agi/omega-sdk")>("@future-agi/omega-sdk");
  return { ...actual, agent: omegaMocks.agent, runAgent: omegaMocks.runAgent };
});

const { StructuredEditCodingBackend } = await import(
  "../../../src/orchestration/execution/structured-edit-coding-backend"
);

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

describe("EngineeringWorkflowCoordinator approved Developer continuation", () => {
  let root: string;
  let repositoryRoot: string;
  let worktreeRoot: string;
  let databasePath: string;
  let transaction: OrchestrationTransactionCoordinator | undefined;
  let preApprovalBackendCalls: number;
  let nextExecutionNumber: number;

  beforeEach(() => {
    omegaMocks.agent.mockClear();
    omegaMocks.runAgent.mockReset();
    preApprovalBackendCalls = 0;
    nextExecutionNumber = 1;
    root = mkdtempSync(join(tmpdir(), "devguard-coordinator-developer-"));
    repositoryRoot = join(root, "repository");
    worktreeRoot = join(root, "developer-worktree");
    databasePath = join(root, "workflow.db");

    mkdirSync(repositoryRoot, { recursive: true });
    git(["init", "-q", "-b", "trunk"], repositoryRoot);
    git(["config", "core.autocrlf", "false"], repositoryRoot);
    git(["config", "user.email", "test@example.com"], repositoryRoot);
    git(["config", "user.name", "DEVGUARD Test"], repositoryRoot);
    writeFileSync(join(repositoryRoot, "app.txt"), "before\nbaseline\nafter\n", "utf8");
    git(["add", "app.txt"], repositoryRoot);
    git(["commit", "-q", "-m", "baseline"], repositoryRoot);
    git(["worktree", "add", "-b", "feature/developer-continuation", worktreeRoot, "trunk"], repositoryRoot);
  });

  afterEach(() => {
    transaction?.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function createPendingApproval() {
    transaction = new OrchestrationTransactionCoordinator(databasePath);
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    const orchestrator = new WorkflowExecutionOrchestrator(
      registry,
      transaction,
      () => new Date().toISOString(),
      () => `coordinator-test-execution-${nextExecutionNumber++}`,
    );
    const preApprovalBackend = new FakeAgentExecutionBackend((request) => {
      preApprovalBackendCalls += 1;
      return { outcome: "succeeded", output: { completedStep: request.stepId } };
    });
    const preApprovalAdapter = new AgentExecutionAdapter(orchestrator, preApprovalBackend);
    const approvalStore = new SqliteApprovalStore(transaction.rawDatabase());
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator,
      adapter: preApprovalAdapter,
      coordinator: transaction,
      backends: new Map<string, AgentExecutionBackend>(),
      approvalStore,
      approvalFactory: (workflowRunId, stepId) => `${workflowRunId}-${stepId}-approval`,
    });

    const workflowRunId = "developer-continuation-run";
    const timestamp = new Date().toISOString();
    engineering.createWorkflow({
      workflowRunId,
      definition: ENGINEERING_WORKFLOW_DEFINITION,
      state: WorkflowStateSchema.parse({
        workflowId: ENGINEERING_WORKFLOW_DEFINITION.id,
        workflowRunId,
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
        startedAt: timestamp,
        updatedAt: timestamp,
      }),
    });

    for (const stepId of ["requirements", "architecture-impact", "manager-plan"]) {
      const result = await preApprovalAdapter.execute({
        workflowRunId,
        stepId,
        correlationId: `preapproval-${stepId}`,
        input: { stepId },
      });
      expect(result.status).toBe("succeeded");
    }

    const approvalId = engineering.requestPlanningApproval(
      workflowRunId,
      "manager-plan",
      { expiresAt: "2099-01-01T00:00:00.000Z" },
    );
    return { workflowRunId, approvalId, approvalStore, engineering };
  }

  function reopenWithDeveloperBackend() {
    transaction = new OrchestrationTransactionCoordinator(databasePath);
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    const orchestrator = new WorkflowExecutionOrchestrator(
      registry,
      transaction,
      () => new Date().toISOString(),
      () => `coordinator-test-execution-${nextExecutionNumber++}`,
    );
    const backend = new StructuredEditCodingBackend({
      workspaceRoot: worktreeRoot,
      repositoryRoot,
      approvedPaths: ["app.txt"],
      expectedBehavior: "Replace baseline with developer-smoke.",
      acceptanceCriteria: ["app.txt contains developer-smoke"],
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const approvalStore = new SqliteApprovalStore(transaction.rawDatabase());
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator,
      adapter,
      coordinator: transaction,
      backends: new Map([[DEVELOPER_AGENT_ID, backend]]),
      approvalStore,
      approvalRequiredStepId: "manager-plan",
    });
    return { engineering, approvalStore };
  }

  it("blocks Developer while approval is pending and after rejection", async () => {
    const { workflowRunId, approvalId, approvalStore } = await createPendingApproval();
    expect(() => transaction?.close()).not.toThrow();
    transaction = undefined;

    let reopened = reopenWithDeveloperBackend();
    expect(reopened.approvalStore.get(approvalId).outcome).toBe("pending");
    await expect(reopened.engineering.executeStep({
      workflowRunId,
      stepId: "development",
      correlationId: "developer-must-wait",
      stepInput: "Replace baseline.",
    })).rejects.toThrow(/awaiting approval/);
    expect(omegaMocks.runAgent).not.toHaveBeenCalled();
    transaction?.close();
    transaction = undefined;

    const decisionTransaction = new OrchestrationTransactionCoordinator(databasePath);
    const decisionStore = new SqliteApprovalStore(decisionTransaction.rawDatabase());
    decisionStore.decide({
      approvalId,
      outcome: "rejected",
      decidedBy: "test-approver",
      decidedAt: new Date().toISOString(),
    });
    decisionTransaction.close();

    reopened = reopenWithDeveloperBackend();
    expect(() => reopened.engineering.resumeAfterApproval(workflowRunId, approvalId)).toThrow(/rejected/);
    await expect(reopened.engineering.executeStep({
      workflowRunId,
      stepId: "development",
      correlationId: "developer-after-rejection",
      stepInput: "Replace baseline.",
    })).rejects.toThrow(/awaiting approval/);
    expect(omegaMocks.runAgent).not.toHaveBeenCalled();
  });

  it("executes Developer after persisted approval and reconstruction, preserving earlier completions and the real change", async () => {
    const { workflowRunId, approvalId } = await createPendingApproval();
    transaction?.close();
    transaction = undefined;

    const decisionTransaction = new OrchestrationTransactionCoordinator(databasePath);
    const decisionStore = new SqliteApprovalStore(decisionTransaction.rawDatabase());
    expect(decisionStore.get(approvalId).outcome).toBe("pending");
    decisionStore.decide({
      approvalId,
      outcome: "approved",
      decidedBy: "test-approver",
      decidedAt: new Date().toISOString(),
    });
    decisionTransaction.close();

    const reopened = reopenWithDeveloperBackend();
    expect(reopened.engineering.reconstruct(workflowRunId)).toMatchObject({
      status: "awaiting_approval",
      completedStepIds: ["requirements", "architecture-impact", "manager-plan"],
    });
    expect(reopened.approvalStore.get(approvalId).outcome).toBe("approved");
    reopened.engineering.resumeAfterApproval(workflowRunId, approvalId);
    expect(reopened.engineering.inspectNextStep(workflowRunId)).toBe("development");

    omegaMocks.runAgent.mockResolvedValue({
      content: JSON.stringify({
        taskId: "coordinator-test-execution-4",
        edits: [{
          path: "app.txt",
          operation: "replace",
          oldText: "baseline",
          newText: "developer-smoke",
        }],
        explanation: "Apply the approved change to app.txt.",
      }),
    });
    const developerResult = await reopened.engineering.executeStep({
      workflowRunId,
      stepId: "development",
      correlationId: "developer-approved",
      stepInput: "Replace the baseline content with developer-smoke.",
    });
    if (developerResult.status !== "succeeded") {
      const failedExecutions = new SqliteExecutionStore(databasePath);
      const failure = failedExecutions.getExecution(developerResult.executionId);
      failedExecutions.close();
      throw new Error(JSON.stringify(failure.execution.error));
    }

    expect(developerResult).toMatchObject({
      status: "succeeded",
      stepId: "development",
      executionId: "coordinator-test-execution-4",
    });
    expect(preApprovalBackendCalls).toBe(3);
    expect(omegaMocks.runAgent).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(worktreeRoot, "app.txt"), "utf8").replace(/\r\n/g, "\n"))
      .toBe("before\ndeveloper-smoke\nafter\n");
    const diff = git(["diff", "--", "app.txt"], worktreeRoot);
    expect(diff).toContain("-baseline");
    expect(diff).toContain("+developer-smoke");

    transaction?.close();
    transaction = undefined;
    const verify = new OrchestrationTransactionCoordinator(databasePath);
    const persistedWorkflow = verify.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
    expect(persistedWorkflow.state.completedStepIds).toEqual([
      "requirements",
      "architecture-impact",
      "manager-plan",
      "development",
    ]);
    verify.close();

    const executions = new SqliteExecutionStore(databasePath);
    const persistedExecution = executions.getExecution(developerResult.executionId);
    executions.close();
    expect(persistedExecution.execution).toMatchObject({
      executionId: developerResult.executionId,
      workflowRunId,
      stepId: "development",
      status: "succeeded",
      attempt: 1,
    });
    expect(persistedExecution.execution.parentExecutionId).toBeUndefined();
  });
});
