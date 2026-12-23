import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import type { AgentDefinitionInput } from "../../../src/orchestration/contracts/agent";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  type WorkflowRunId,
} from "../../../src/orchestration/contracts/workflow";
import { AgentExecutionAdapter } from "../../../src/orchestration/agent-execution-adapter";
import { EngineeringWorkflowCoordinator } from "../../../src/orchestration/engineering-coordinator";
import type { AgentExecutionBackend } from "../../../src/orchestration/execution/agent-execution-backend";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteApprovalStore } from "../../../src/orchestration/persistence/sqlite-approval-store";
import { SqliteExecutionStore } from "../../../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../../../src/orchestration/persistence/sqlite-store";
import { RecoveryReconciler } from "../../../src/orchestration/recovery-reconciler";
import { WorkflowExecutionOrchestrator } from "../../../src/orchestration/workflow-execution-orchestrator";

const DEFINITION = WorkflowDefinitionSchema.parse({
  id: "crash-resilience",
  name: "Crash Resilience",
  version: "1.0.0",
  steps: [
    { id: "first", name: "First", agentId: "worker", dependencies: [] },
    { id: "second", name: "Second", agentId: "worker", dependencies: ["first"] },
    { id: "third", name: "Third", agentId: "worker", dependencies: ["second"] },
  ],
});

const WORKER: AgentDefinitionInput = {
  id: "worker",
  role: "Developer",
  version: "1.0.0",
  description: "Test-only crash resilience worker.",
  inputSchemaId: "worker.input.v1",
  outputSchemaId: "worker.output.v1",
  executionPolicy: { timeoutMs: 30_000, maxAttempts: 3 },
  enabled: true,
};

interface Runtime {
  readonly coordinator: OrchestrationTransactionCoordinator;
  readonly workflowStore: SqliteWorkflowStore;
  readonly executionStore: SqliteExecutionStore;
  readonly approvalDatabase: DatabaseSync;
  readonly approvalStore: SqliteApprovalStore;
  readonly orchestrator: WorkflowExecutionOrchestrator;
  readonly adapter: AgentExecutionAdapter;
  readonly engineering: EngineeringWorkflowCoordinator;
  readonly recovery: RecoveryReconciler;
}

describe("SQLite crash recovery boundaries", () => {
  let directory: string;
  let databasePath: string;
  let executionNumber: number;
  let openRuntimes: Runtime[];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "devguard-crash-recovery-"));
    databasePath = join(directory, "retained-schema-v4.sqlite");
    executionNumber = 0;
    openRuntimes = [];
  });

  afterEach(() => {
    for (const runtime of openRuntimes) closeRuntime(runtime);
    rmSync(directory, { recursive: true, force: true });
  });

  function openRuntime(): Runtime {
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const workflowStore = new SqliteWorkflowStore(databasePath);
    const executionStore = new SqliteExecutionStore(databasePath);
    const approvalDatabase = new DatabaseSync(databasePath);
    const approvalStore = new SqliteApprovalStore(approvalDatabase);
    const registry = new AgentRegistry();
    registry.register(WORKER);
    const clock = () => new Date(Date.now() + ++executionNumber).toISOString();
    const orchestrator = new WorkflowExecutionOrchestrator(
      registry,
      coordinator,
      clock,
      () => `crash-execution-${++executionNumber}-${randomUUID()}`,
    );
    const backend: AgentExecutionBackend = {
      async execute() {
        return { outcome: "succeeded", output: { accepted: true } };
      },
    };
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const recovery = new RecoveryReconciler(coordinator, workflowStore, executionStore);
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator,
      adapter,
      coordinator,
      backends: new Map([["worker", backend]]),
      approvalStore,
      recoveryReconciler: recovery,
    });
    const runtime = {
      coordinator,
      workflowStore,
      executionStore,
      approvalDatabase,
      approvalStore,
      orchestrator,
      adapter,
      engineering,
      recovery,
    };
    openRuntimes.push(runtime);
    return runtime;
  }

  function closeRuntime(runtime: Runtime): void {
    for (const handle of [
      runtime.approvalDatabase,
      runtime.workflowStore,
      runtime.executionStore,
      runtime.coordinator,
    ]) {
      try {
        handle.close();
      } catch {
        // A test may have already closed this handle to simulate a process restart.
      }
    }
    openRuntimes = openRuntimes.filter((candidate) => candidate !== runtime);
  }

  function createRun(runtime: Runtime, workflowRunId: WorkflowRunId): void {
    const startedAt = new Date(Date.now() - 10_000).toISOString();
    runtime.coordinator.runInTransaction((context) => {
      context.workflow.createWorkflowRun({
        workflowRunId,
        definition: DEFINITION,
        state: WorkflowStateSchema.parse({
          workflowId: DEFINITION.id,
          workflowRunId,
          status: "running",
          currentStepId: null,
          nextStepId: "first",
          completedStepIds: [],
          stepStates: DEFINITION.steps.map((step) => ({
            stepId: step.id,
            status: "pending",
            attemptCount: 0,
          })),
          pendingApprovalId: null,
          startedAt,
          updatedAt: startedAt,
        }),
      });
    });
  }

  function completeStep(runtime: Runtime, workflowRunId: string, stepId: string): string {
    const started = runtime.orchestrator.startStepExecution({
      workflowRunId,
      stepId,
      correlationId: `${workflowRunId}:${stepId}`,
      input: { stepId },
    });
    runtime.orchestrator.completeStepExecution({
      workflowRunId,
      stepId,
      executionId: started.execution.executionId,
      output: { accepted: true },
    });
    return started.execution.executionId;
  }

  function completePrerequisites(runtime: Runtime, workflowRunId: string): string[] {
    return [
      completeStep(runtime, workflowRunId, "first"),
      completeStep(runtime, workflowRunId, "second"),
    ];
  }

  function requestApproval(runtime: Runtime, workflowRunId: string): string {
    return runtime.engineering.requestPlanningApproval(workflowRunId, "third", {
      reason: "Human approval is required before the third step.",
      requestedBy: "test-operator",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
  }

  it("reopens a run interrupted before an execution starts without inventing an execution", () => {
    let runtime = openRuntime();
    createRun(runtime, "before-start");
    closeRuntime(runtime);

    runtime = openRuntime();
    expect(runtime.engineering.reconstruct("before-start")).toMatchObject({
      status: "running",
      nextStepId: "first",
      completedStepIds: [],
    });
    expect(runtime.recovery.inspectRecoverableRuns().find((run) =>
      run.workflowRunId === "before-start")?.classification).toBe("consistent");
    expect(runtime.recovery.reconcileWorkflow("before-start").outcome).toBe("unchanged");
    expect(runtime.executionStore.listExecutionsByWorkflow("before-start")).toEqual([]);
  });

  it("does not retry the atomic started record if interruption occurs before backend invocation", () => {
    let runtime = openRuntime();
    createRun(runtime, "before-backend");
    const started = runtime.orchestrator.startStepExecution({
      workflowRunId: "before-backend",
      stepId: "first",
      correlationId: "before-backend",
      input: {},
    });
    closeRuntime(runtime);

    runtime = openRuntime();
    const inspection = runtime.recovery.inspectRecoverableRuns()
      .find((run) => run.workflowRunId === "before-backend");
    expect(inspection?.classification).toBe("resumable");
    expect(inspection?.findings[0]?.reason).toContain("liveness cannot be determined");
    expect(runtime.recovery.reconcileWorkflow("before-backend").outcome).toBe("unchanged");
    expect(runtime.executionStore.getExecution(started.execution.executionId).execution.status)
      .toBe("running");
    expect(runtime.executionStore.listExecutionsByWorkflow("before-backend")).toHaveLength(1);
  });

  it("leaves an in-flight backend call ambiguous after reopening SQLite", async () => {
    let runtime = openRuntime();
    createRun(runtime, "during-backend");
    let backendInvoked = false;
    const neverSettles = new Promise<never>(() => {});
    const operation = runtime.adapter.execute({
      workflowRunId: "during-backend",
      stepId: "first",
      correlationId: "during-backend",
      input: {},
    }, {
      backend: {
        execute() {
          backendInvoked = true;
          return neverSettles;
        },
      },
    });
    expect(backendInvoked).toBe(true);
    closeRuntime(runtime);

    runtime = openRuntime();
    expect(runtime.recovery.reconcileWorkflow("during-backend").outcome).toBe("unchanged");
    expect(runtime.recovery.inspectRecoverableRuns().find((run) =>
      run.workflowRunId === "during-backend")?.classification).toBe("resumable");
    expect(runtime.executionStore.listExecutionsByWorkflow("during-backend")).toHaveLength(1);
    expect(runtime.engineering.inspectNextStep("during-backend")).toBeNull();
    void operation;
  });

  it("does not infer success when a backend returned but completion was not persisted", async () => {
    let runtime = openRuntime();
    createRun(runtime, "returned-before-persist");
    const started = runtime.orchestrator.startStepExecution({
      workflowRunId: "returned-before-persist",
      stepId: "first",
      correlationId: "returned-before-persist",
      input: {},
    });
    const backend: AgentExecutionBackend = {
      async execute() {
        return { outcome: "succeeded", output: { accepted: true } };
      },
    };
    const returned = await backend.execute({
      workflowRunId: "returned-before-persist",
      stepId: "first",
      executionId: started.execution.executionId,
      agentId: WORKER.id,
      correlationId: "returned-before-persist",
      input: {},
      signal: new AbortController().signal,
    });
    expect(returned.outcome).toBe("succeeded");
    closeRuntime(runtime);

    runtime = openRuntime();
    expect(runtime.recovery.reconcileWorkflow("returned-before-persist").outcome).toBe("unchanged");
    const persisted = runtime.executionStore.getExecution(started.execution.executionId).execution;
    expect(persisted.status).toBe("running");
    expect("output" in persisted).toBe(false);
    expect("completedAt" in persisted).toBe(false);
    expect(runtime.engineering.reconstruct("returned-before-persist").completedStepIds).toEqual([]);
  });

  it("preserves persisted completion and does not make the completed step eligible again", () => {
    let runtime = openRuntime();
    createRun(runtime, "after-completion");
    const completedExecutionId = completeStep(runtime, "after-completion", "first");
    closeRuntime(runtime);

    runtime = openRuntime();
    expect(runtime.recovery.reconcileWorkflow("after-completion").outcome).toBe("unchanged");
    expect(runtime.engineering.reconstruct("after-completion")).toMatchObject({
      status: "running",
      completedStepIds: ["first"],
    });
    expect(runtime.engineering.inspectNextStep("after-completion")).toBe("second");
    expect(runtime.executionStore.getExecution(completedExecutionId).execution.status).toBe("succeeded");
    expect(runtime.executionStore.listExecutionsByWorkflow("after-completion")).toHaveLength(1);
  });

  it("keeps a pending approval unchanged across restart and reconciliation", () => {
    let runtime = openRuntime();
    createRun(runtime, "pending-approval");
    const priorExecutions = completePrerequisites(runtime, "pending-approval");
    const approvalId = requestApproval(runtime, "pending-approval");
    closeRuntime(runtime);

    runtime = openRuntime();
    expect(runtime.engineering.reconstruct("pending-approval").status).toBe("awaiting_approval");
    expect(runtime.recovery.reconcileWorkflow("pending-approval").outcome).toBe("unchanged");
    expect(runtime.approvalStore.get(approvalId).outcome).toBe("pending");
    expect(runtime.engineering.inspectNextStep("pending-approval")).toBeNull();
    expect(runtime.executionStore.listExecutionsByWorkflow("pending-approval")
      .map(({ execution }) => execution.executionId)).toEqual(priorExecutions);
  });

  it("does not auto-resume after an approved decision persisted before workflow continuation", () => {
    let runtime = openRuntime();
    createRun(runtime, "approval-before-resume");
    completePrerequisites(runtime, "approval-before-resume");
    const approvalId = requestApproval(runtime, "approval-before-resume");
    runtime.approvalStore.decide({
      approvalId,
      outcome: "approved",
      decidedBy: "test-operator",
      decidedAt: new Date().toISOString(),
      decisionReason: "Persisted approval before the process interruption.",
    });
    closeRuntime(runtime);

    runtime = openRuntime();
    expect(runtime.approvalStore.get(approvalId).outcome).toBe("approved");
    expect(runtime.engineering.reconstruct("approval-before-resume").status)
      .toBe("awaiting_approval");
    expect(runtime.recovery.reconcileWorkflow("approval-before-resume").outcome).toBe("unchanged");
    expect(runtime.engineering.inspectNextStep("approval-before-resume")).toBeNull();

    runtime.engineering.resumeAfterApproval("approval-before-resume", approvalId);
    expect(runtime.engineering.reconstruct("approval-before-resume").status).toBe("running");
    expect(runtime.engineering.inspectNextStep("approval-before-resume")).toBe("third");
  });

  it.each(["rejected", "cancelled", "expired"] as const)(
    "blocks progression after a persisted %s approval",
    (outcome) => {
      let runtime = openRuntime();
      const workflowRunId = `blocked-${outcome}`;
      createRun(runtime, workflowRunId);
      completePrerequisites(runtime, workflowRunId);
      const approvalId = requestApproval(runtime, workflowRunId);
      if (outcome === "expired") {
        runtime.approvalStore.expire(approvalId, new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString());
      } else {
        runtime.approvalStore.decide({
          approvalId,
          outcome,
          decidedBy: "test-operator",
          decidedAt: new Date().toISOString(),
          decisionReason: `Persisted ${outcome} decision.`,
        });
      }
      closeRuntime(runtime);

      runtime = openRuntime();
      expect(runtime.approvalStore.get(approvalId).outcome).toBe(outcome);
      expect(() => runtime.engineering.resumeAfterApproval(workflowRunId, approvalId)).toThrow();
      expect(runtime.engineering.reconstruct(workflowRunId).status).toBe("awaiting_approval");
      expect(runtime.executionStore.listExecutionsByWorkflow(workflowRunId)).toHaveLength(2);
    },
  );

  it("preserves an interrupted remediation attempt and its reason/lineage without retrying it", () => {
    let runtime = openRuntime();
    createRun(runtime, "during-remediation");
    const first = runtime.orchestrator.startStepExecution({
      workflowRunId: "during-remediation",
      stepId: "first",
      correlationId: "remediation",
      input: {},
    });
    runtime.orchestrator.failStepExecution({
      workflowRunId: "during-remediation",
      stepId: "first",
      executionId: first.execution.executionId,
      error: { code: "VALIDATION_FAILED", message: "Initial validation failed" },
    });
    const retry = runtime.orchestrator.retryStepExecution({
      workflowRunId: "during-remediation",
      stepId: "first",
      correlationId: "remediation",
      remediationReason: "Address the persisted validation failure",
      input: { fix: "bounded remediation" },
    });
    closeRuntime(runtime);

    runtime = openRuntime();
    expect(runtime.recovery.reconcileWorkflow("during-remediation").outcome).toBe("unchanged");
    expect(runtime.recovery.inspectRecoverableRuns().find((run) =>
      run.workflowRunId === "during-remediation")?.classification).toBe("resumable");
    expect(runtime.executionStore.getExecution(retry.execution.executionId).execution).toMatchObject({
      status: "running",
      attempt: 2,
      isRetry: true,
      parentExecutionId: first.execution.executionId,
      remediationReason: "Address the persisted validation failure",
    });
    expect(runtime.executionStore.listExecutionsByWorkflow("during-remediation")).toHaveLength(2);
  });
});
