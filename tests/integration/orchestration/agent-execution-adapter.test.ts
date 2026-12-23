import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  WorkflowDefinitionSchema,
  type WorkflowDefinition,
  type WorkflowRunId,
  type WorkflowState,
  WorkflowStateSchema,
} from "../../../src/orchestration/contracts/workflow";
import { AgentRegistry, AgentNotFoundError } from "../../../src/orchestration/agent-registry";
import type { AgentDefinitionInput } from "../../../src/orchestration/contracts/agent";
import { SqliteWorkflowStore } from "../../../src/orchestration/persistence/sqlite-store";
import { SqliteExecutionStore } from "../../../src/orchestration/persistence/sqlite-execution-store";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import {
  ApprovalPendingError,
  WorkflowExecutionOrchestrator,
} from "../../../src/orchestration/workflow-execution-orchestrator";
import { RecoveryReconciler } from "../../../src/orchestration/recovery-reconciler";
import {
  AgentExecutionAdapter,
  type AgentExecutionAdapterResult,
} from "../../../src/orchestration/agent-execution-adapter";
import type { AgentExecutionBackendRequest } from "../../../src/orchestration/execution/agent-execution-backend";
import { FakeAgentExecutionBackend } from "../../../src/orchestration/execution/fake-agent-execution-backend";

const definition: WorkflowDefinition = WorkflowDefinitionSchema.parse({
  id: "delivery",
  name: "Delivery",
  version: "1.0.0",
  steps: [
    { id: "analyze", name: "Analyze", agentId: "analyst", dependencies: [] },
  ],
});

function makeState(
  workflowRunId: WorkflowRunId,
  overrides: Partial<WorkflowState> = {},
): WorkflowState {
  const timestamp = "2026-01-01T00:00:00.000Z";
  return WorkflowStateSchema.parse({
    workflowId: "delivery",
    workflowRunId,
    status: "running",
    currentStepId: null,
    nextStepId: "analyze",
    completedStepIds: [],
    stepStates: [
      { stepId: "analyze", status: "pending", attemptCount: 0 },
    ],
    pendingApprovalId: null,
    startedAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  });
}

const agentDefinitions: readonly AgentDefinitionInput[] = [
  {
    id: "analyst", role: "Developer", version: "1.0.0", description: "Analyzes.",
    inputSchemaId: "analyst.input", outputSchemaId: "analyst.output",
    executionPolicy: { timeoutMs: 30_000, maxAttempts: 3 }, enabled: true,
  },
];

describe("AgentExecutionAdapter", () => {
  let temporaryDirectory: string;
  let databasePath: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-adapter-"));
    databasePath = join(temporaryDirectory, "nested", "workflow.db");
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  function seedRun(workflowRunId: WorkflowRunId, overrides: Partial<WorkflowState> = {}): void {
    const seed = new SqliteWorkflowStore(databasePath);
    seed.createWorkflowRun({
      workflowRunId,
      definition,
      state: makeState(workflowRunId, overrides),
    });
    seed.close();
  }

  function createOrchestrator(registerAgent = true): {
    coordinator: OrchestrationTransactionCoordinator;
    orchestrator: WorkflowExecutionOrchestrator;
    registry: AgentRegistry;
  } {
    const registry = new AgentRegistry();
    if (registerAgent) {
      for (const agent of agentDefinitions) registry.register(agent);
    }
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    return { coordinator, orchestrator, registry };
  }

  function dbSnapshot() {
    const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    const workflowRuns = db.prepare("SELECT * FROM workflow_runs ORDER BY workflow_run_id").all();
    const executions = db.prepare("SELECT * FROM agent_executions ORDER BY execution_id").all();
    const events = db.prepare("SELECT * FROM workflow_events ORDER BY workflow_run_id, sequence").all();
    db.close();
    return { workflowRuns, executions, events };
  }

  it("1. successful backend execution updates workflow and execution state", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    const backend = new FakeAgentExecutionBackend(() => ({
      outcome: "succeeded",
      output: { result: "analysis complete" },
    }));
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    const result = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: { task: "go" },
    });

    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") throw new Error("unreachable");
    expect(result.execution.status).toBe("succeeded");
    expect(result.execution.output).toEqual({ result: "analysis complete" });
    expect(result.workflowState.state.stepStates[0].status).toBe("completed");
    coordinator.close();

    const executionStore = new SqliteExecutionStore(databasePath);
    expect(executionStore.getExecution(result.executionId).execution.output).toEqual({
      result: "analysis complete",
    });
    executionStore.close();
  });

  it("2. backend failure records a failed execution", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    const backend = new FakeAgentExecutionBackend(() => ({
      outcome: "failed",
      error: { code: "AGENT_ERROR", message: "agent crashed" },
    }));
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    const result = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
    });

    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("unreachable");
    expect(result.execution.error).toEqual({ code: "AGENT_ERROR", message: "agent crashed" });
    expect(result.workflowState.state.stepStates[0].status).toBe("failed");
    coordinator.close();

    const executionStore = new SqliteExecutionStore(databasePath);
    expect(executionStore.getExecution(result.executionId).execution.status).toBe("failed");
    executionStore.close();
  });

  it("3. backend is invoked only after the start transaction has committed", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    let observedStatusAtCallTime: string | undefined;

    const backend = new FakeAgentExecutionBackend((request) => {
      const freshStore = new SqliteExecutionStore(databasePath);
      observedStatusAtCallTime = freshStore.getExecution(request.executionId).execution.status;
      freshStore.close();
      return { outcome: "succeeded", output: {} };
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
    });

    expect(observedStatusAtCallTime).toBe("running");
    coordinator.close();
  });

  it("4. the backend runs with no SQLite transaction held by the adapter", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();

    const backend = new FakeAgentExecutionBackend(() => {
      // If the adapter incorrectly called the backend from inside the
      // coordinator's still-open BEGIN IMMEDIATE transaction, this second
      // writer transaction on the same file would be blocked/busy.
      const probe = new DatabaseSync(databasePath, {
        enableForeignKeyConstraints: true,
        timeout: 200,
      });
      probe.exec("BEGIN IMMEDIATE");
      probe.exec("COMMIT");
      probe.close();
      return { outcome: "succeeded", output: {} };
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    const result = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
    });

    expect(result.status).toBe("succeeded");
    coordinator.close();
  });

  it("5. workflow state remains consistent with execution state after completion", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    const backend = new FakeAgentExecutionBackend(() => ({ outcome: "succeeded", output: { ok: true } }));
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    const result = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
    });
    coordinator.close();

    const workflowStore = new SqliteWorkflowStore(databasePath);
    const executionStore = new SqliteExecutionStore(databasePath);
    const record = workflowStore.getWorkflowState("run-1");
    const stepState = record.state.stepStates.find((s) => s.stepId === "analyze");
    const stored = executionStore.getExecution(result.executionId);
    expect(stepState?.status).toBe("completed");
    expect(stored.execution.status).toBe("succeeded");
    expect(stepState?.executionId).toBe(stored.execution.executionId);
    workflowStore.close();
    executionStore.close();
  });

  it("6. correlation and execution IDs propagate correctly to the backend", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    let captured: AgentExecutionBackendRequest | undefined;
    const backend = new FakeAgentExecutionBackend((request) => {
      captured = request;
      return { outcome: "succeeded", output: {} };
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    const result = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-xyz", input: { a: 1 },
    });

    expect(captured).toBeDefined();
    expect(captured?.workflowRunId).toBe("run-1");
    expect(captured?.stepId).toBe("analyze");
    expect(captured?.correlationId).toBe("corr-xyz");
    expect(captured?.agentId).toBe("analyst");
    expect(captured?.executionId).toBe(result.executionId);
    expect(captured?.input).toEqual({ a: 1 });
    coordinator.close();
  });

  it("7. timeout aborts the backend and is reported through the failure path", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    const backend = new FakeAgentExecutionBackend(
      () => ({ outcome: "succeeded", output: {} }),
      { delayMs: 500 },
    );
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    const start = Date.now();
    const result = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {}, timeoutMs: 30,
    });
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(500);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("unreachable");
    expect(result.execution.error?.code).toBe("EXECUTION_ABORTED");
    expect(result.execution.error?.message).toMatch(/timed out/i);
    coordinator.close();
  });

  it("8. an external AbortSignal aborts the backend and is reported through the failure path", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    const backend = new FakeAgentExecutionBackend(
      () => ({ outcome: "succeeded", output: {} }),
      { delayMs: 500 },
    );
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("user cancelled")), 20);

    const result = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      signal: controller.signal,
    });

    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("unreachable");
    expect(result.execution.error?.code).toBe("EXECUTION_ABORTED");
    expect(result.execution.error?.message).toMatch(/user cancelled/);
    coordinator.close();
  });

  it("9. unsupported cancellation is never reported as success or persisted as failure", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    const backend = new FakeAgentExecutionBackend(
      () => ({ outcome: "succeeded", output: {} }),
      { delayMs: 500, confirmedOnAbort: false },
    );
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("cannot confirm backend stopped")), 20);

    const result: AgentExecutionAdapterResult = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      signal: controller.signal,
    });

    expect(result.status).toBe("unsupported-cancellation");
    coordinator.close();

    const executionStore = new SqliteExecutionStore(databasePath);
    const workflowStore = new SqliteWorkflowStore(databasePath);
    expect(executionStore.getExecution(result.executionId).execution.status).toBe("running");
    const record = workflowStore.getWorkflowState("run-1");
    expect(record.state.stepStates[0].status).toBe("running");
    executionStore.close();
    workflowStore.close();
  });

  it("10. an unexpected backend error propagates and is not hidden or silently persisted", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    const backend = new FakeAgentExecutionBackend(() => {
      throw new Error("backend has a bug");
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    await expect(adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
    })).rejects.toThrow("backend has a bug");
    coordinator.close();

    const executionStore = new SqliteExecutionStore(databasePath);
    const workflowStore = new SqliteWorkflowStore(databasePath);
    const executions = executionStore.listExecutionsByWorkflow("run-1");
    expect(executions).toHaveLength(1);
    expect(executions[0].execution.status).toBe("running");
    const record = workflowStore.getWorkflowState("run-1");
    expect(record.state.stepStates[0].status).toBe("running");
    executionStore.close();
    workflowStore.close();
  });

  it("11. a transaction/start failure prevents the backend from ever being invoked", async () => {
    seedRun("run-1", { pendingApprovalId: "approval-1" });
    const { coordinator, orchestrator } = createOrchestrator();
    const backend = new FakeAgentExecutionBackend(() => ({ outcome: "succeeded", output: {} }));
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    await expect(adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
    })).rejects.toThrow(ApprovalPendingError);

    expect(backend.calls).toHaveLength(0);
    coordinator.close();
  });

  it("11b. an unregistered agent prevents the backend from ever being invoked", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator(false);
    const backend = new FakeAgentExecutionBackend(() => ({ outcome: "succeeded", output: {} }));
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    await expect(adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
    })).rejects.toThrow(AgentNotFoundError);

    expect(backend.calls).toHaveLength(0);
    coordinator.close();
  });

  it("12. a run left running after unsupported cancellation remains compatible with existing recovery", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    const backend = new FakeAgentExecutionBackend(
      () => ({ outcome: "succeeded", output: {} }),
      { delayMs: 500, confirmedOnAbort: false },
    );
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);

    const result = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      signal: controller.signal,
    });
    expect(result.status).toBe("unsupported-cancellation");
    coordinator.close();

    const workflowStore = new SqliteWorkflowStore(databasePath);
    const executionStore = new SqliteExecutionStore(databasePath);
    const reconcilerCoordinator = new OrchestrationTransactionCoordinator(databasePath);
    const reconciler = new RecoveryReconciler(reconcilerCoordinator, workflowStore, executionStore);

    const inspection = reconciler.inspectRecoverableRuns();
    expect(inspection).toHaveLength(1);
    expect(inspection[0].workflowRunId).toBe("run-1");
    expect(inspection[0].classification).toBe("resumable");

    reconcilerCoordinator.close();
    workflowStore.close();
    executionStore.close();
  });
});
