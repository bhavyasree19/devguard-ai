import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WorkflowDefinitionSchema,
  type WorkflowDefinition,
  type WorkflowRunId,
  type WorkflowState,
  WorkflowStateSchema,
} from "../../../src/orchestration/contracts/workflow";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import {
  PRODUCT_ANALYST_AGENT_ID,
  ARCHITECTURE_ANALYST_AGENT_ID,
  registerStage48Agents,
} from "../../../src/orchestration/agent-definitions";
import { SqliteWorkflowStore } from "../../../src/orchestration/persistence/sqlite-store";
import { SqliteExecutionStore } from "../../../src/orchestration/persistence/sqlite-execution-store";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import { WorkflowExecutionOrchestrator } from "../../../src/orchestration/workflow-execution-orchestrator";
import { RecoveryReconciler } from "../../../src/orchestration/recovery-reconciler";
import { AgentExecutionAdapter } from "../../../src/orchestration/agent-execution-adapter";
import { FakeAgentExecutionBackend } from "../../../src/orchestration/execution/fake-agent-execution-backend";

const definition: WorkflowDefinition = WorkflowDefinitionSchema.parse({
  id: "product-and-impact",
  name: "Product and Impact Analysis",
  version: "1.0.0",
  steps: [
    { id: "analyze-product", name: "Analyze Product", agentId: PRODUCT_ANALYST_AGENT_ID, dependencies: [] },
    { id: "analyze-impact", name: "Analyze Impact", agentId: ARCHITECTURE_ANALYST_AGENT_ID, dependencies: ["analyze-product"] },
  ],
});

function makeState(workflowRunId: WorkflowRunId, overrides: Partial<WorkflowState> = {}): WorkflowState {
  const timestamp = "2026-01-01T00:00:00.000Z";
  return WorkflowStateSchema.parse({
    workflowId: "product-and-impact",
    workflowRunId,
    status: "running",
    currentStepId: null,
    nextStepId: "analyze-product",
    completedStepIds: [],
    stepStates: [
      { stepId: "analyze-product", status: "pending", attemptCount: 0 },
      { stepId: "analyze-impact", status: "pending", attemptCount: 0 },
    ],
    pendingApprovalId: null,
    startedAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  });
}

describe("Stage 4.8 agent registration + orchestration integration", () => {
  let temporaryDirectory: string;
  let databasePath: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-stage48-"));
    databasePath = join(temporaryDirectory, "workflow.db");
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  function seedRun(workflowRunId: WorkflowRunId, overrides: Partial<WorkflowState> = {}): void {
    const seed = new SqliteWorkflowStore(databasePath);
    seed.createWorkflowRun({ workflowRunId, definition, state: makeState(workflowRunId, overrides) });
    seed.close();
  }

  function createOrchestrator(): { coordinator: OrchestrationTransactionCoordinator; orchestrator: WorkflowExecutionOrchestrator; registry: AgentRegistry } {
    const registry = new AgentRegistry();
    registerStage48Agents(registry);
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    return { coordinator, orchestrator, registry };
  }

  it("1. registers both Stage 4.8 agents with the real AgentRegistry under stable ids and roles", () => {
    const registry = new AgentRegistry();
    registerStage48Agents(registry);

    const productAnalyst = registry.get(PRODUCT_ANALYST_AGENT_ID);
    const architectureAnalyst = registry.get(ARCHITECTURE_ANALYST_AGENT_ID);

    expect(productAnalyst.role).toBe("Product Analyst");
    expect(architectureAnalyst.role).toBe("Architecture & Impact Analyst");
    expect(registry.findByRole("Product Analyst")).toHaveLength(1);
    expect(registry.findByRole("Architecture & Impact Analyst")).toHaveLength(1);
  });

  it("2. a valid execution for both agents completes and persists real evidence", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    const productBackend = new FakeAgentExecutionBackend(() => ({
      outcome: "succeeded",
      output: { requirementId: "x", summary: "Password reset via email.", priority: "P1", severity: "high" },
    }));
    const adapter = new AgentExecutionAdapter(orchestrator, productBackend);

    const result = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze-product", correlationId: "corr-1",
      input: "Users need to reset their password via email.",
    });

    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") throw new Error("unreachable");
    expect(result.execution.output).toEqual({ requirementId: "x", summary: "Password reset via email.", priority: "P1", severity: "high" });
    expect(result.workflowState.state.completedStepIds).toContain("analyze-product");
    coordinator.close();

    // Independently re-read from SQLite — never trust only the in-memory return value.
    const executionStore = new SqliteExecutionStore(databasePath);
    const persisted = executionStore.getExecution(result.executionId);
    executionStore.close();
    expect(persisted.execution.status).toBe("succeeded");
    expect(persisted.execution.output).toEqual({ requirementId: "x", summary: "Password reset via email.", priority: "P1", severity: "high" });
  });

  it("3. invalid output from a backend (never resolved into a typed success) surfaces as a thrown error, nothing persisted as succeeded", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    const backend = new FakeAgentExecutionBackend(() => {
      throw new Error("backend produced invalid output and could not resolve a typed outcome");
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    await expect(adapter.execute({
      workflowRunId: "run-1", stepId: "analyze-product", correlationId: "corr-1", input: "x",
    })).rejects.toThrow(/invalid output/);
    coordinator.close();

    const workflowStore = new SqliteWorkflowStore(databasePath);
    const record = workflowStore.getWorkflowState("run-1");
    workflowStore.close();
    // The step is left exactly as startStepExecution left it: "running", for recovery to handle.
    expect(record.state.stepStates.find((s) => s.stepId === "analyze-product")?.status).toBe("running");
  });

  it("4. a reported backend failure (e.g. HALLUCINATED_MODULE_REFERENCE-style validation failure) is persisted as failed", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    const backend = new FakeAgentExecutionBackend(() => ({
      outcome: "failed",
      error: { code: "HALLUCINATED_MODULE_REFERENCE", message: "Model referenced a module not present in the real discovered modules" },
    }));
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    const result = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze-product", correlationId: "corr-1", input: "x",
    });

    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("unreachable");
    expect(result.execution.error).toEqual({ code: "HALLUCINATED_MODULE_REFERENCE", message: "Model referenced a module not present in the real discovered modules" });
    coordinator.close();

    const executionStore = new SqliteExecutionStore(databasePath);
    const persisted = executionStore.getExecution(result.executionId);
    executionStore.close();
    expect(persisted.execution.status).toBe("failed");
  });

  it("5. a run left running after an unsupported cancellation remains compatible with existing recovery", async () => {
    seedRun("run-1");
    const { coordinator, orchestrator } = createOrchestrator();
    const backend = new FakeAgentExecutionBackend(
      () => ({ outcome: "succeeded", output: { requirementId: "x" } }),
      { delayMs: 500, confirmedOnAbort: false },
    );
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);

    const result = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze-product", correlationId: "corr-1", input: "x",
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

  it("6. a Digital Twin graph snapshot persists as ordinary execution output — no second source of truth", async () => {
    seedRun("run-1", {
      nextStepId: "analyze-impact",
      currentStepId: "analyze-product",
      completedStepIds: ["analyze-product"],
      stepStates: [
        { stepId: "analyze-product", status: "completed", attemptCount: 1, completedAt: "2026-01-01T00:00:00.000Z" },
        { stepId: "analyze-impact", status: "pending", attemptCount: 0 },
      ],
    });
    const { coordinator, orchestrator } = createOrchestrator();
    const graphSnapshot = {
      requirementId: "x",
      repository: { root: ".", scannedAt: "2026-01-01T00:00:00.000Z", fileCount: 2, moduleCount: 2, testCount: 0 },
      discoveredModules: [{ id: "src/a.ts", kind: "source", sizeBytes: 10 }],
      dependencyEdges: [],
      impactedFiles: [],
      impactedModules: [],
    };
    const backend = new FakeAgentExecutionBackend(() => ({ outcome: "succeeded", output: graphSnapshot }));
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    const result = await adapter.execute({
      workflowRunId: "run-1", stepId: "analyze-impact", correlationId: "corr-1", input: "x",
    });
    expect(result.status).toBe("succeeded");
    coordinator.close();

    if (result.status !== "succeeded") throw new Error("unreachable");
    const executionStore = new SqliteExecutionStore(databasePath);
    const persisted = executionStore.getExecution(result.executionId);
    executionStore.close();
    expect(persisted.execution.output).toEqual(graphSnapshot);
  });
});
