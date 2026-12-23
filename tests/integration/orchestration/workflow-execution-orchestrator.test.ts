import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  type WorkflowDefinition,
  type WorkflowRunId,
  type WorkflowState,
} from "../../../src/orchestration/contracts/workflow";
import { transitionStep } from "../../../src/orchestration/workflow-state-machine";
import {
  ConcurrentStepExecution,
  DependenciesNotSatisfied,
  InvalidStepTransition,
  InvalidWorkflowLifecycle,
  UnknownStep,
} from "../../../src/orchestration/workflow-state-machine";
import { AgentRegistry, AgentNotFoundError } from "../../../src/orchestration/agent-registry";
import type { AgentDefinitionInput } from "../../../src/orchestration/contracts/agent";
import {
  AgentExecutionManager,
  InvalidExecutionTransitionError,
} from "../../../src/orchestration/agent-execution-manager";
import {
  DuplicateExecutionError,
  InvalidExecutionRetryError,
} from "../../../src/orchestration/persistence/execution-store";
import { WorkflowRevisionConflictError } from "../../../src/orchestration/persistence/workflow-store";
import { SqliteWorkflowStore } from "../../../src/orchestration/persistence/sqlite-store";
import { SqliteExecutionStore } from "../../../src/orchestration/persistence/sqlite-execution-store";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import {
  ApprovalPendingError,
  ExecutionWorkflowStepMismatchError,
  InvalidRemediationReasonError,
  RetryLimitExceededError,
  WorkflowExecutionOrchestrator,
} from "../../../src/orchestration/workflow-execution-orchestrator";

const definition: WorkflowDefinition = WorkflowDefinitionSchema.parse({
  id: "delivery",
  name: "Delivery",
  version: "1.0.0",
  steps: [
    { id: "analyze", name: "Analyze", agentId: "analyst", dependencies: [] },
    { id: "verify", name: "Verify", agentId: "reviewer", dependencies: ["analyze"] },
    { id: "document", name: "Document", agentId: "writer", dependencies: [] },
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
      { stepId: "verify", status: "pending", attemptCount: 0 },
      { stepId: "document", status: "pending", attemptCount: 0 },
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
  {
    id: "reviewer", role: "QA & Test Intelligence", version: "1.0.0", description: "Reviews.",
    inputSchemaId: "reviewer.input", outputSchemaId: "reviewer.output",
    executionPolicy: { timeoutMs: 30_000, maxAttempts: 3 }, enabled: true,
  },
  {
    id: "writer", role: "Recovery & Documentation", version: "1.0.0", description: "Writes.",
    inputSchemaId: "writer.input", outputSchemaId: "writer.output",
    executionPolicy: { timeoutMs: 30_000, maxAttempts: 3 }, enabled: true,
  },
];

function registerAgents(registry: AgentRegistry): void {
  for (const agent of agentDefinitions) registry.register(agent);
}

function makeClock(startIso: string, stepMs = 1000): () => string {
  let current = new Date(startIso).getTime();
  return () => {
    const iso = new Date(current).toISOString();
    current += stepMs;
    return iso;
  };
}

function makeIdGenerator(prefix: string): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

describe("WorkflowExecutionOrchestrator", () => {
  let temporaryDirectory: string;
  let databasePath: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-orchestrator-"));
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

  /** Fails a running step+execution directly via the plain stores (no orchestrator failStepExecution exists yet). */
  function failStepManually(
    workflowRunId: WorkflowRunId,
    stepId: string,
    executionId: string,
    failedAt: string,
  ): void {
    const executionStore = new SqliteExecutionStore(databasePath);
    const stored = executionStore.getExecution(executionId);
    executionStore.updateExecution({
      executionId,
      expectedRevision: stored.revision,
      execution: {
        ...stored.execution,
        status: "failed",
        completedAt: failedAt,
        error: { code: "FAILED", message: "forced failure" },
      },
    });
    executionStore.close();

    const workflowStore = new SqliteWorkflowStore(databasePath);
    const record = workflowStore.getWorkflowState(workflowRunId);
    const newState = transitionStep(
      record.definition,
      record.state,
      stepId,
      "failed",
      failedAt,
      { errorSummary: "forced failure" },
    );
    workflowStore.updateWorkflowState({
      workflowRunId,
      expectedRevision: record.revision,
      state: newState,
    });
    workflowStore.close();
  }

  function createOrchestrator(
    clock: () => string = makeClock("2026-01-01T00:00:00.000Z"),
    idGenerator: () => string = makeIdGenerator("exec"),
  ): {
    coordinator: OrchestrationTransactionCoordinator;
    orchestrator: WorkflowExecutionOrchestrator;
    registry: AgentRegistry;
    clock: () => string;
  } {
    const registry = new AgentRegistry();
    registerAgents(registry);
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator, clock, idGenerator);
    return { coordinator, orchestrator, registry, clock };
  }

  function dbSnapshot() {
    const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    const workflowRuns = db.prepare("SELECT * FROM workflow_runs ORDER BY workflow_run_id").all();
    const executions = db.prepare("SELECT * FROM agent_executions ORDER BY execution_id").all();
    const events = db.prepare("SELECT * FROM workflow_events ORDER BY workflow_run_id, sequence").all();
    db.close();
    return { workflowRuns, executions, events };
  }

  describe("startStepExecution", () => {
    it("successfully starts the first attempt and persists workflow state, execution, and event", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();

      const result = orchestrator.startStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        correlationId: "corr-1",
        input: { task: "analyze" },
      });

      expect(result.workflowState.revision).toBe(2);
      expect(result.workflowState.state.status).toBe("running");
      expect(result.workflowState.state.currentStepId).toBe("analyze");
      expect(result.execution.status).toBe("running");
      expect(result.execution.executionId).toBe("exec-1");
      expect(result.execution.attempt).toBe(1);
      expect(result.execution.isRetry).toBe(false);

      coordinator.close();

      const workflowStore = new SqliteWorkflowStore(databasePath);
      const persistedEvents = workflowStore.getLifecycleEvents("run-1", 0);
      expect(persistedEvents).toHaveLength(1);
      expect(persistedEvents[0]).toMatchObject({
        type: "step.started",
        sequence: 1,
        payload: { stepId: "analyze" },
      });
      workflowStore.close();

      const executionStore = new SqliteExecutionStore(databasePath);
      expect(executionStore.getExecution("exec-1").execution.status).toBe("running");
      executionStore.close();
    });

    it("rejects an unknown step", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();

      expect(() => orchestrator.startStepExecution({
        workflowRunId: "run-1",
        stepId: "missing-step",
        correlationId: "corr-1",
        input: {},
      })).toThrow(UnknownStep);
      coordinator.close();
    });

    it("rejects a step whose agent is not registered", () => {
      seedRun("run-1");
      const registry = new AgentRegistry(); // no agents registered
      const coordinator = new OrchestrationTransactionCoordinator(databasePath);
      const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);

      expect(() => orchestrator.startStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        correlationId: "corr-1",
        input: {},
      })).toThrow(AgentNotFoundError);
      coordinator.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare("SELECT COUNT(*) AS count FROM agent_executions").get()?.count).toBe(0);
      verify.close();
    });

    it("rejects starting a step whose dependencies are not satisfied", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();

      expect(() => orchestrator.startStepExecution({
        workflowRunId: "run-1",
        stepId: "verify",
        correlationId: "corr-1",
        input: {},
      })).toThrow(DependenciesNotSatisfied);
      coordinator.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare("SELECT revision FROM workflow_runs WHERE workflow_run_id = 'run-1'").get()?.revision).toBe(1);
      expect(verify.prepare("SELECT COUNT(*) AS count FROM agent_executions").get()?.count).toBe(0);
      verify.close();
    });

    it("rejects starting a step while a human approval is pending", () => {
      seedRun("run-1", { pendingApprovalId: "approval-1" });
      const { coordinator, orchestrator } = createOrchestrator();

      expect(() => orchestrator.startStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        correlationId: "corr-1",
        input: {},
      })).toThrow(ApprovalPendingError);
      coordinator.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare("SELECT revision FROM workflow_runs WHERE workflow_run_id = 'run-1'").get()?.revision).toBe(1);
      verify.close();
    });

    it("rejects starting a second step while another is already running", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();

      orchestrator.startStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        correlationId: "corr-1",
        input: {},
      });

      expect(() => orchestrator.startStepExecution({
        workflowRunId: "run-1",
        stepId: "document",
        correlationId: "corr-2",
        input: {},
      })).toThrow(ConcurrentStepExecution);
      coordinator.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare("SELECT COUNT(*) AS count FROM agent_executions").get()?.count).toBe(1);
      expect(verify.prepare("SELECT revision FROM workflow_runs WHERE workflow_run_id = 'run-1'").get()?.revision).toBe(2);
      verify.close();
    });

    it("rejects a duplicate execution ID reused across workflow runs, rolling back the second run's state", () => {
      seedRun("run-1");
      seedRun("run-2");
      const clock = makeClock("2026-01-01T00:00:00.000Z");
      const idGenerator = () => "shared-exec-id";
      const { coordinator, orchestrator } = createOrchestrator(clock, idGenerator);

      orchestrator.startStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        correlationId: "corr-1",
        input: {},
      });

      expect(() => orchestrator.startStepExecution({
        workflowRunId: "run-2",
        stepId: "analyze",
        correlationId: "corr-2",
        input: {},
      })).toThrow(DuplicateExecutionError);
      coordinator.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT revision, status FROM workflow_runs WHERE workflow_run_id = 'run-2'",
      ).get()).toEqual({ revision: 1, status: "running" });
      expect(verify.prepare(
        "SELECT COUNT(*) AS count FROM agent_executions WHERE workflow_run_id = 'run-2'",
      ).get()?.count).toBe(0);
      expect(verify.prepare(
        "SELECT COUNT(*) AS count FROM workflow_events WHERE workflow_run_id = 'run-2'",
      ).get()?.count).toBe(0);
      verify.close();
    });
  });

  describe("completeStepExecution", () => {
    it("successfully completes a running step and persists both records", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        correlationId: "corr-1",
        input: {},
      });

      const result = orchestrator.completeStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-1",
        output: { result: "done" },
      });

      expect(result.workflowState.revision).toBe(3);
      expect(result.execution.status).toBe("succeeded");
      expect(result.execution.output).toEqual({ result: "done" });
      coordinator.close();

      const workflowStore = new SqliteWorkflowStore(databasePath);
      const events = workflowStore.getLifecycleEvents("run-1", 0);
      expect(events.map((event) => event.type)).toEqual(["step.started", "step.completed"]);
      workflowStore.close();
    });

    it("rejects completing an unknown execution ID", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });

      expect(() => orchestrator.completeStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "does-not-exist",
        output: {},
      })).toThrow();
      coordinator.close();
    });

    it("rejects completion when the execution belongs to a different workflow run", () => {
      seedRun("run-1");
      seedRun("run-2");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });

      expect(() => orchestrator.completeStepExecution({
        workflowRunId: "run-2",
        stepId: "analyze",
        executionId: "exec-1",
        output: {},
      })).toThrow(ExecutionWorkflowStepMismatchError);
      coordinator.close();
    });

    it("rejects completion when the execution belongs to a different step", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      orchestrator.completeStepExecution({
        workflowRunId: "run-1", stepId: "analyze", executionId: "exec-1", output: {},
      });
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "verify", correlationId: "corr-2", input: {},
      });

      expect(() => orchestrator.completeStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-2",
        output: {},
      })).toThrow(ExecutionWorkflowStepMismatchError);
      coordinator.close();
    });

    it("rejects completion when the execution is no longer the step's current execution", () => {
      seedRun("run-1");
      const { coordinator, orchestrator, clock } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      failStepManually("run-1", "analyze", "exec-1", clock());
      orchestrator.retryStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1",
        remediationReason: "Re-evaluate after the persisted failed execution", input: {},
      });

      expect(() => orchestrator.completeStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-1", // superseded by the retry (exec-2)
        output: {},
      })).toThrow(ExecutionWorkflowStepMismatchError);
      coordinator.close();
    });

    it("rejects completing an execution that already succeeded", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      orchestrator.completeStepExecution({
        workflowRunId: "run-1", stepId: "analyze", executionId: "exec-1", output: {},
      });

      expect(() => orchestrator.completeStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-1",
        output: {},
      })).toThrow(InvalidExecutionTransitionError);
      coordinator.close();
    });

    it("rejects an invalid workflow transition and rolls back an already-succeeded execution write", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });

      // Cancel the workflow at the workflow level without touching step state,
      // so the step's executionId still matches "exec-1" but the workflow
      // itself can no longer legally transition a step.
      const workflowStore = new SqliteWorkflowStore(databasePath);
      const record = workflowStore.getWorkflowState("run-1");
      workflowStore.updateWorkflowState({
        workflowRunId: "run-1",
        expectedRevision: record.revision,
        state: WorkflowStateSchema.parse({
          ...record.state,
          status: "cancelled",
          currentStepId: null,
          nextStepId: null,
          completedAt: "2026-01-01T00:00:05.000Z",
        }),
      });
      workflowStore.close();

      expect(() => orchestrator.completeStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-1",
        output: {},
      })).toThrow(InvalidWorkflowLifecycle);
      coordinator.close();

      // The execution must remain exactly as it was before the failed
      // completeStepExecution call: still running, revision unchanged.
      const executionStore = new SqliteExecutionStore(databasePath);
      const stillRunning = executionStore.getExecution("exec-1");
      expect(stillRunning.execution.status).toBe("running");
      expect(stillRunning.revision).toBe(2);
      executionStore.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT COUNT(*) AS count FROM workflow_events WHERE workflow_run_id = 'run-1' AND event_type = 'step.completed'",
      ).get()?.count).toBe(0);
      verify.close();
    });
  });

  describe("failStepExecution", () => {
    it("successfully fails a running step and persists both records", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        correlationId: "corr-1",
        input: {},
      });

      const result = orchestrator.failStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-1",
        error: { code: "AGENT_ERROR", message: "agent crashed" },
      });

      expect(result.workflowState.revision).toBe(3);
      expect(result.execution.status).toBe("failed");
      expect(result.execution.error).toEqual({ code: "AGENT_ERROR", message: "agent crashed" });
      const stepState = result.workflowState.state.stepStates.find((s) => s.stepId === "analyze");
      expect(stepState?.status).toBe("failed");
      expect(stepState?.errorSummary).toBe("agent crashed");
      coordinator.close();

      const workflowStore = new SqliteWorkflowStore(databasePath);
      const events = workflowStore.getLifecycleEvents("run-1", 0);
      expect(events.map((event) => event.type)).toEqual(["step.started", "step.failed"]);
      expect(events[1]).toMatchObject({
        type: "step.failed",
        payload: { stepId: "analyze", errorCode: "AGENT_ERROR", message: "agent crashed" },
      });
      workflowStore.close();

      const executionStore = new SqliteExecutionStore(databasePath);
      const stored = executionStore.getExecution("exec-1");
      expect(stored.execution.status).toBe("failed");
      expect(stored.execution.completedAt).toBeDefined();
      executionStore.close();
    });

    it("rejects failing an unknown execution ID", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });

      expect(() => orchestrator.failStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "does-not-exist",
        error: { code: "E", message: "m" },
      })).toThrow();
      coordinator.close();
    });

    it("rejects failure when the execution belongs to a different workflow run", () => {
      seedRun("run-1");
      seedRun("run-2");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });

      expect(() => orchestrator.failStepExecution({
        workflowRunId: "run-2",
        stepId: "analyze",
        executionId: "exec-1",
        error: { code: "E", message: "m" },
      })).toThrow(ExecutionWorkflowStepMismatchError);
      coordinator.close();
    });

    it("rejects failure when the execution belongs to a different step", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      orchestrator.completeStepExecution({
        workflowRunId: "run-1", stepId: "analyze", executionId: "exec-1", output: {},
      });
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "verify", correlationId: "corr-2", input: {},
      });

      expect(() => orchestrator.failStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-2",
        error: { code: "E", message: "m" },
      })).toThrow(ExecutionWorkflowStepMismatchError);
      coordinator.close();
    });

    it("rejects failure when the execution is no longer the step's current execution (superseded by a retry)", () => {
      seedRun("run-1");
      const { coordinator, orchestrator, clock } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      failStepManually("run-1", "analyze", "exec-1", clock());
      orchestrator.retryStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1",
        remediationReason: "Re-evaluate after the persisted failed execution", input: {},
      });

      expect(() => orchestrator.failStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-1", // superseded by the retry (exec-2)
        error: { code: "E", message: "m" },
      })).toThrow(ExecutionWorkflowStepMismatchError);
      coordinator.close();
    });

    it("rejects failing an execution that already succeeded (attempt to fail a completed execution)", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      orchestrator.completeStepExecution({
        workflowRunId: "run-1", stepId: "analyze", executionId: "exec-1", output: {},
      });

      expect(() => orchestrator.failStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-1",
        error: { code: "E", message: "m" },
      })).toThrow(InvalidExecutionTransitionError);
      coordinator.close();
    });

    it("rejects a duplicate failStepExecution call once the execution is already failed, leaving state unchanged (idempotency)", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      orchestrator.failStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-1",
        error: { code: "E", message: "first failure" },
      });
      const before = dbSnapshot();

      expect(() => orchestrator.failStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-1",
        error: { code: "E", message: "second failure" },
      })).toThrow(InvalidExecutionTransitionError);
      coordinator.close();

      expect(dbSnapshot()).toEqual(before);
    });

    it("is unaffected by an unrelated pending approval (failure reporting for already-started work is not an approval-gated start)", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });

      const workflowStore = new SqliteWorkflowStore(databasePath);
      const record = workflowStore.getWorkflowState("run-1");
      workflowStore.updateWorkflowState({
        workflowRunId: "run-1",
        expectedRevision: record.revision,
        state: WorkflowStateSchema.parse({ ...record.state, pendingApprovalId: "approval-1" }),
      });
      workflowStore.close();

      const result = orchestrator.failStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-1",
        error: { code: "E", message: "agent crashed" },
      });
      expect(result.execution.status).toBe("failed");
      coordinator.close();
    });

    it("rejects an invalid workflow transition and rolls back an already-failed execution write", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });

      // Cancel the workflow at the workflow level without touching step state,
      // so the step's executionId still matches "exec-1" but the workflow
      // itself can no longer legally transition a step.
      const workflowStore = new SqliteWorkflowStore(databasePath);
      const record = workflowStore.getWorkflowState("run-1");
      workflowStore.updateWorkflowState({
        workflowRunId: "run-1",
        expectedRevision: record.revision,
        state: WorkflowStateSchema.parse({
          ...record.state,
          status: "cancelled",
          currentStepId: null,
          nextStepId: null,
          completedAt: "2026-01-01T00:00:05.000Z",
        }),
      });
      workflowStore.close();

      expect(() => orchestrator.failStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        executionId: "exec-1",
        error: { code: "E", message: "m" },
      })).toThrow(InvalidWorkflowLifecycle);
      coordinator.close();

      // The execution must remain exactly as it was before the failed
      // failStepExecution call: still running, revision unchanged.
      const executionStore = new SqliteExecutionStore(databasePath);
      const stillRunning = executionStore.getExecution("exec-1");
      expect(stillRunning.execution.status).toBe("running");
      expect(stillRunning.revision).toBe(2);
      executionStore.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT COUNT(*) AS count FROM workflow_events WHERE workflow_run_id = 'run-1' AND event_type = 'step.failed'",
      ).get()?.count).toBe(0);
      verify.close();
    });

    it("rolls back the failure commit when the workflow revision has already moved underneath it (concurrent revision conflict)", () => {
      seedRun("run-1");
      const { coordinator, orchestrator, registry, clock } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      const before = dbSnapshot();

      expect(() => coordinator.runInTransaction((ctx) => {
        const record = ctx.workflow.getWorkflowState("run-1");
        const manager = new AgentExecutionManager(registry, ctx.execution);
        const failedAt = clock();
        manager.failExecution("exec-1", { code: "E", message: "boom" }, failedAt);
        const newState = transitionStep(
          record.definition,
          record.state,
          "analyze",
          "failed",
          failedAt,
          { errorSummary: "boom" },
        );
        // A stale, deliberately-wrong expectedRevision stands in for a
        // concurrent writer having already moved this run forward: proves
        // that failStepExecution's atomic commit path (the same
        // ctx.workflow.executeTransaction call) rolls back the execution
        // write too, not just the workflow write.
        ctx.workflow.executeTransaction({
          workflowRunId: "run-1",
          expectedRevision: 999,
          expectedNextSequence: 2,
          state: newState,
          events: [{
            type: "step.failed",
            eventId: "exec-1-failed",
            workflowId: "delivery",
            workflowRunId: "run-1",
            sequence: 2,
            timestamp: failedAt,
            payload: { stepId: "analyze", errorCode: "E", message: "boom" },
          }],
        });
      })).toThrow(WorkflowRevisionConflictError);
      coordinator.close();

      expect(dbSnapshot()).toEqual(before);
    });
  });

  describe("retryStepExecution", () => {
    it("successfully retries a failed step with correct parent and incremented attempt", () => {
      seedRun("run-1");
      const { coordinator, orchestrator, clock } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      failStepManually("run-1", "analyze", "exec-1", clock());

      const result = orchestrator.retryStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        correlationId: "corr-1",
        remediationReason: "Correct the first attempt based on its persisted failure",
        input: { retry: true },
      });

      expect(result.execution.isRetry).toBe(true);
      expect(result.execution.parentExecutionId).toBe("exec-1");
      expect(result.execution.attempt).toBe(2);
      expect(result.execution.status).toBe("running");
      expect(result.execution.remediationReason)
        .toBe("Correct the first attempt based on its persisted failure");

      const entry = result.workflowState.state.stepStates
        .find((s) => s.stepId === "analyze")!.executionHistory.at(-1)!;
      expect(entry.parentExecutionId).toBe(result.execution.parentExecutionId);
      expect(entry.attempt).toBe(result.execution.attempt);

      coordinator.close();
    });

    it("persists the remediation reason with the retry execution", () => {
      seedRun("run-retry-reason");
      const { coordinator, orchestrator, clock } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-retry-reason",
        stepId: "analyze",
        correlationId: "retry-reason",
        input: {},
      });
      orchestrator.failStepExecution({
        workflowRunId: "run-retry-reason",
        stepId: "analyze",
        executionId: "exec-1",
        error: { code: "VALIDATION_FAILED", message: "Initial validation failed" },
      });

      const retry = orchestrator.retryStepExecution({
        workflowRunId: "run-retry-reason",
        stepId: "analyze",
        correlationId: "retry-reason",
        remediationReason: "Correct the output identified by validation",
        input: { change: "validated correction" },
      });
      coordinator.close();

      const reopened = new SqliteExecutionStore(databasePath);
      expect(reopened.getExecution(retry.execution.executionId).execution).toMatchObject({
        isRetry: true,
        attempt: 2,
        parentExecutionId: "exec-1",
        remediationReason: "Correct the output identified by validation",
      });
      reopened.close();
    });

    it("rejects an empty remediation reason without changing persistence", () => {
      seedRun("run-empty-reason");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-empty-reason",
        stepId: "analyze",
        correlationId: "empty-reason",
        input: {},
      });
      orchestrator.failStepExecution({
        workflowRunId: "run-empty-reason",
        stepId: "analyze",
        executionId: "exec-1",
        error: { code: "FAILED", message: "First attempt failed" },
      });
      const before = dbSnapshot();

      expect(() => orchestrator.retryStepExecution({
        workflowRunId: "run-empty-reason",
        stepId: "analyze",
        correlationId: "empty-reason",
        remediationReason: "   ",
        input: {},
      })).toThrow(InvalidRemediationReasonError);
      coordinator.close();
      expect(dbSnapshot()).toEqual(before);
    });

    it("stops at the agent policy maxAttempts and preserves all historical attempts", () => {
      seedRun("run-retry-limit");
      const { coordinator, orchestrator } = createOrchestrator();
      const failCurrentAttempt = (executionId: string): void => {
        orchestrator.failStepExecution({
          workflowRunId: "run-retry-limit",
          stepId: "analyze",
          executionId,
          error: { code: "VALIDATION_FAILED", message: `Attempt ${executionId} failed validation` },
        });
      };

      orchestrator.startStepExecution({
        workflowRunId: "run-retry-limit",
        stepId: "analyze",
        correlationId: "bounded-retry",
        input: {},
      });
      failCurrentAttempt("exec-1");
      orchestrator.retryStepExecution({
        workflowRunId: "run-retry-limit",
        stepId: "analyze",
        correlationId: "bounded-retry",
        remediationReason: "Fix validation issue from attempt one",
        input: {},
      });
      failCurrentAttempt("exec-2");
      orchestrator.retryStepExecution({
        workflowRunId: "run-retry-limit",
        stepId: "analyze",
        correlationId: "bounded-retry",
        remediationReason: "Fix validation issue from attempt two",
        input: {},
      });
      failCurrentAttempt("exec-3");

      const before = dbSnapshot();
      expect(() => orchestrator.retryStepExecution({
        workflowRunId: "run-retry-limit",
        stepId: "analyze",
        correlationId: "bounded-retry",
        remediationReason: "Do not exceed the configured total attempt limit",
        input: {},
      })).toThrow(RetryLimitExceededError);
      coordinator.close();

      expect(dbSnapshot()).toEqual(before);
      const verify = new SqliteExecutionStore(databasePath);
      const attempts = verify.listExecutionsByWorkflow("run-retry-limit")
        .map(({ execution }) => execution);
      expect(attempts.map((execution) => execution.executionId)).toEqual(["exec-1", "exec-2", "exec-3"]);
      expect(attempts.map((execution) => execution.attempt)).toEqual([1, 2, 3]);
      expect(attempts.map((execution) => execution.parentExecutionId ?? null))
        .toEqual([null, "exec-1", "exec-2"]);
      expect(attempts.every((execution) => execution.status === "failed")).toBe(true);
      verify.close();
    });

    it("rejects retrying a step that is currently running (not failed)", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });

      expect(() => orchestrator.retryStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        correlationId: "corr-1",
        remediationReason: "Retry only after failure",
        input: {},
      })).toThrow(InvalidStepTransition);
      coordinator.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare("SELECT COUNT(*) AS count FROM agent_executions").get()?.count).toBe(1);
      verify.close();
    });

    it("rejects retrying a step while a human approval is pending", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      failStepManually("run-1", "analyze", "exec-1", "2026-01-01T00:00:03.000Z");

      const workflowStore = new SqliteWorkflowStore(databasePath);
      const record = workflowStore.getWorkflowState("run-1");
      workflowStore.updateWorkflowState({
        workflowRunId: "run-1",
        expectedRevision: record.revision,
        state: WorkflowStateSchema.parse({ ...record.state, pendingApprovalId: "approval-1" }),
      });
      workflowStore.close();

      expect(() => orchestrator.retryStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        correlationId: "corr-1",
        remediationReason: "Retry only after failure",
        input: {},
      })).toThrow(ApprovalPendingError);
      coordinator.close();
    });

    it("rejects a retry whose lineage drifted from the independently validated agent_executions rows", () => {
      seedRun("run-1");
      const { coordinator, orchestrator, clock } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      failStepManually("run-1", "analyze", "exec-1", clock());
      orchestrator.retryStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1",
        remediationReason: "Retry after first persisted failure", input: {},
      });
      failStepManually("run-1", "analyze", "exec-2", clock());
      coordinator.close();

      // Tamper with the persisted attemptCount for "analyze" so the state
      // machine will compute the wrong next attempt number, independent of
      // what agent_executions actually has recorded for exec-2 (attempt 2).
      const raw = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const row = raw.prepare(
        "SELECT state_json FROM workflow_runs WHERE workflow_run_id = 'run-1'",
      ).get();
      const state = JSON.parse(String(row?.state_json)) as {
        stepStates: Array<{ stepId: string; attemptCount: number }>;
      };
      const stepState = state.stepStates.find((s) => s.stepId === "analyze")!;
      stepState.attemptCount = 5; // true latest attempt in agent_executions is 2
      raw.prepare(
        "UPDATE workflow_runs SET state_json = ? WHERE workflow_run_id = 'run-1'",
      ).run(JSON.stringify(state));
      raw.close();

      const { coordinator: coordinator2, orchestrator: orchestrator2 } = createOrchestrator(
        makeClock("2026-01-01T00:01:00.000Z"),
        makeIdGenerator("retry-exec"),
      );

      expect(() => orchestrator2.retryStepExecution({
        workflowRunId: "run-1",
        stepId: "analyze",
        correlationId: "corr-1",
        remediationReason: "Retry after persisted lineage check",
        input: {},
      })).toThrow(InvalidExecutionRetryError);
      coordinator2.close();

      // Neither the tampered workflow state nor agent_executions gained a
      // new row from the rejected retry attempt.
      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT COUNT(*) AS count FROM agent_executions WHERE workflow_run_id = 'run-1'",
      ).get()?.count).toBe(2);
      verify.close();
    });
  });

  describe("atomicity across all three operations", () => {
    it("leaves no partial writes when startStepExecution's execution write fails", () => {
      seedRun("run-1");
      seedRun("run-2");
      const idGenerator = () => "shared-exec-id";
      const { coordinator, orchestrator } = createOrchestrator(
        makeClock("2026-01-01T00:00:00.000Z"),
        idGenerator,
      );
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      const before = dbSnapshot();

      expect(() => orchestrator.startStepExecution({
        workflowRunId: "run-2", stepId: "analyze", correlationId: "corr-2", input: {},
      })).toThrow(DuplicateExecutionError);
      coordinator.close();

      expect(dbSnapshot()).toEqual(before);
    });

    it("leaves no partial writes when completeStepExecution's workflow write fails", () => {
      seedRun("run-1");
      const { coordinator, orchestrator } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });

      const workflowStore = new SqliteWorkflowStore(databasePath);
      const record = workflowStore.getWorkflowState("run-1");
      workflowStore.updateWorkflowState({
        workflowRunId: "run-1",
        expectedRevision: record.revision,
        state: WorkflowStateSchema.parse({
          ...record.state, status: "cancelled", currentStepId: null, nextStepId: null,
          completedAt: "2026-01-01T00:00:05.000Z",
        }),
      });
      workflowStore.close();
      const before = dbSnapshot();

      expect(() => orchestrator.completeStepExecution({
        workflowRunId: "run-1", stepId: "analyze", executionId: "exec-1", output: {},
      })).toThrow(InvalidWorkflowLifecycle);
      coordinator.close();

      expect(dbSnapshot()).toEqual(before);
    });

    it("leaves no partial writes when retryStepExecution's lineage check fails", () => {
      seedRun("run-1");
      const { coordinator, orchestrator, clock } = createOrchestrator();
      orchestrator.startStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1", input: {},
      });
      failStepManually("run-1", "analyze", "exec-1", clock());
      orchestrator.retryStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1",
        remediationReason: "Retry after first persisted failure", input: {},
      });
      failStepManually("run-1", "analyze", "exec-2", clock());
      coordinator.close();

      const raw = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const row = raw.prepare(
        "SELECT state_json FROM workflow_runs WHERE workflow_run_id = 'run-1'",
      ).get();
      const state = JSON.parse(String(row?.state_json)) as {
        stepStates: Array<{ stepId: string; attemptCount: number }>;
      };
      state.stepStates.find((s) => s.stepId === "analyze")!.attemptCount = 5;
      raw.prepare(
        "UPDATE workflow_runs SET state_json = ? WHERE workflow_run_id = 'run-1'",
      ).run(JSON.stringify(state));
      raw.close();

      const before = dbSnapshot();
      const { coordinator: coordinator2, orchestrator: orchestrator2 } = createOrchestrator(
        makeClock("2026-01-01T00:01:00.000Z"),
        makeIdGenerator("retry-exec"),
      );

      expect(() => orchestrator2.retryStepExecution({
        workflowRunId: "run-1", stepId: "analyze", correlationId: "corr-1",
        remediationReason: "Retry after persisted lineage check", input: {},
      })).toThrow(InvalidExecutionRetryError);
      coordinator2.close();

      expect(dbSnapshot()).toEqual(before);
    });
  });
});
