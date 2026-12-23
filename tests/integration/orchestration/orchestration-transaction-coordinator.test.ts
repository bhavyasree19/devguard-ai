import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  type WorkflowRunId,
  type WorkflowStatus,
} from "../../../src/orchestration/contracts/workflow";
import {
  AgentExecutionSchema,
  type AgentExecution,
} from "../../../src/orchestration/execution/execution-contracts";
import {
  AsynchronousOrchestrationCallbackError,
  NestedOrchestrationTransactionError,
  OrchestrationCoordinatorClosedError,
  OrchestrationTransactionBeginError,
  OrchestrationTransactionCoordinator,
} from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import {
  SqliteWorkflowStore,
  SqliteWorkflowStoreSchemaCompatibilityError,
} from "../../../src/orchestration/persistence/sqlite-store";
import { SqliteExecutionStore } from "../../../src/orchestration/persistence/sqlite-execution-store";
import { WorkflowRevisionConflictError } from "../../../src/orchestration/persistence/workflow-store";
import { DuplicateExecutionError } from "../../../src/orchestration/persistence/execution-store";

const definition = WorkflowDefinitionSchema.parse({
  id: "delivery",
  name: "Delivery",
  version: "1.0.0",
  steps: [
    { id: "analyze", name: "Analyze", agentId: "analyst", dependencies: [] },
  ],
});

function makeState(
  workflowRunId: WorkflowRunId,
  status: WorkflowStatus = "pending",
) {
  const timestamp = "2026-12-21T10:00:00Z";
  return WorkflowStateSchema.parse({
    workflowId: "delivery",
    workflowRunId,
    status,
    currentStepId: null,
    nextStepId: "analyze",
    completedStepIds: [],
    stepStates: [
      { stepId: "analyze", status: "pending", attemptCount: 0 },
    ],
    pendingApprovalId: null,
    startedAt: timestamp,
    updatedAt: timestamp,
  });
}

function makeExecution(overrides: Partial<AgentExecution> = {}): AgentExecution {
  return AgentExecutionSchema.parse({
    executionId: "execution-1",
    workflowRunId: "run-1",
    stepId: "analyze",
    agentId: "analyst",
    correlationId: "correlation-1",
    attempt: 1,
    isRetry: false,
    status: "pending",
    input: { task: "do it" },
    ...overrides,
  });
}

describe("OrchestrationTransactionCoordinator", () => {
  let temporaryDirectory: string;
  let databasePath: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-coordinator-"));
    databasePath = join(temporaryDirectory, "nested", "workflow.db");
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  function seedRun1(): void {
    const seed = new SqliteWorkflowStore(databasePath);
    seed.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState("run-1"),
    });
    seed.close();
  }

  function seedRun1AndExecution1(): void {
    seedRun1();
    const execSeed = new SqliteExecutionStore(databasePath);
    execSeed.createExecution(makeExecution());
    execSeed.close();
  }

  it("bootstraps a fresh database to schema version 7 from a file path", () => {
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    coordinator.close();

    const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(verify.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(7);
    verify.close();
  });

  it("commits a successful workflow-only transaction", () => {
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    coordinator.runInTransaction((ctx) => {
      ctx.workflow.createWorkflowRun({
        workflowRunId: "run-1",
        definition,
        state: makeState("run-1"),
      });
    });
    coordinator.close();

    const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(verify.prepare(
      "SELECT workflow_run_id FROM workflow_runs WHERE workflow_run_id = 'run-1'",
    ).get()?.workflow_run_id).toBe("run-1");
    verify.close();
  });

  it("commits a successful execution-only transaction", () => {
    seedRun1();
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    coordinator.runInTransaction((ctx) => {
      ctx.execution.createExecution(makeExecution());
    });
    coordinator.close();

    const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(verify.prepare(
      "SELECT execution_id FROM agent_executions WHERE execution_id = 'execution-1'",
    ).get()?.execution_id).toBe("execution-1");
    verify.close();
  });

  it("commits a successful combined workflow and execution transaction", () => {
    seedRun1();
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    coordinator.runInTransaction((ctx) => {
      ctx.workflow.updateWorkflowState({
        workflowRunId: "run-1",
        expectedRevision: 1,
        state: makeState("run-1", "running"),
      });
      ctx.execution.createExecution(makeExecution());
    });
    coordinator.close();

    const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(verify.prepare(
      "SELECT revision, status FROM workflow_runs WHERE workflow_run_id = 'run-1'",
    ).get()).toEqual({ revision: 2, status: "running" });
    expect(verify.prepare(
      "SELECT execution_id FROM agent_executions WHERE execution_id = 'execution-1'",
    ).get()?.execution_id).toBe("execution-1");
    verify.close();
  });

  it("THE CRITICAL ACCEPTANCE TEST: rolls back a successful workflow write when the execution write fails, using the actual coordinator", () => {
    seedRun1AndExecution1();

    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    expect(() => coordinator.runInTransaction((ctx) => {
      ctx.workflow.updateWorkflowState({
        workflowRunId: "run-1",
        expectedRevision: 1,
        state: makeState("run-1", "running"),
      });
      // execution-1 already exists outside this transaction: this must fail.
      ctx.execution.createExecution(makeExecution());
    })).toThrow(DuplicateExecutionError);
    coordinator.close();

    const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(verify.prepare(
      "SELECT revision, status FROM workflow_runs WHERE workflow_run_id = 'run-1'",
    ).get()).toEqual({ revision: 1, status: "pending" });
    expect(verify.prepare(
      "SELECT revision, status FROM agent_executions WHERE execution_id = 'execution-1'",
    ).get()).toEqual({ revision: 1, status: "pending" });
    verify.close();
  });

  it("rolls back a successful execution write when the subsequent workflow write fails", () => {
    seedRun1();
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);

    expect(() => coordinator.runInTransaction((ctx) => {
      ctx.execution.createExecution(makeExecution());
      ctx.workflow.updateWorkflowState({
        workflowRunId: "run-1",
        expectedRevision: 99,
        state: makeState("run-1", "running"),
      });
    })).toThrow(WorkflowRevisionConflictError);
    coordinator.close();

    const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(verify.prepare(
      "SELECT COUNT(*) AS count FROM agent_executions",
    ).get()?.count).toBe(0);
    expect(verify.prepare(
      "SELECT revision FROM workflow_runs WHERE workflow_run_id = 'run-1'",
    ).get()?.revision).toBe(1);
    verify.close();
  });

  it("rolls back when the callback throws an arbitrary error after a successful write", () => {
    seedRun1();
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);

    expect(() => coordinator.runInTransaction((ctx) => {
      ctx.execution.createExecution(makeExecution());
      throw new Error("callback-level failure unrelated to persistence");
    })).toThrow("callback-level failure unrelated to persistence");
    coordinator.close();

    const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(verify.prepare(
      "SELECT COUNT(*) AS count FROM agent_executions",
    ).get()?.count).toBe(0);
    verify.close();
  });

  it("returns the callback's result only after a successful commit", () => {
    seedRun1();
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const revision = coordinator.runInTransaction((ctx) =>
      ctx.execution.createExecution(makeExecution()).revision);
    expect(revision).toBe(1);
    coordinator.close();

    const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(verify.prepare(
      "SELECT 1 AS found FROM agent_executions WHERE execution_id = 'execution-1'",
    ).get()?.found).toBe(1);
    verify.close();
  });

  it("rejects a nested runInTransaction call without issuing a second BEGIN, and rolls back the outer transaction", () => {
    seedRun1();
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);

    expect(() => coordinator.runInTransaction((ctx) => {
      ctx.execution.createExecution(makeExecution());
      coordinator.runInTransaction(() => undefined);
    })).toThrow(NestedOrchestrationTransactionError);
    coordinator.close();

    const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(verify.prepare(
      "SELECT COUNT(*) AS count FROM agent_executions",
    ).get()?.count).toBe(0);
    verify.close();
  });

  it("rejects a Promise-returning callback and rolls back", () => {
    seedRun1();
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);

    expect(() => coordinator.runInTransaction((ctx) => {
      ctx.execution.createExecution(makeExecution());
      return Promise.resolve("not allowed");
    })).toThrow(AsynchronousOrchestrationCallbackError);
    coordinator.close();

    const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(verify.prepare(
      "SELECT COUNT(*) AS count FROM agent_executions",
    ).get()?.count).toBe(0);
    verify.close();
  });

  it("rejects runInTransaction after close()", () => {
    seedRun1();
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    coordinator.close();

    expect(() => coordinator.runInTransaction(() => undefined))
      .toThrow(OrchestrationCoordinatorClosedError);
  });

  it("closes an owned connection without throwing on a repeated close() call", () => {
    seedRun1();
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    coordinator.close();
    expect(() => coordinator.close()).not.toThrow();
  });

  it("never closes an injected, caller-owned connection", () => {
    seedRun1();
    const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    const coordinator = new OrchestrationTransactionCoordinator(connection);
    coordinator.runInTransaction((ctx) => {
      ctx.execution.createExecution(makeExecution());
    });
    coordinator.close();

    expect(() => connection.prepare("SELECT 1 AS probe").get()).not.toThrow();
    connection.close();
  });

  it("does not bypass trigger-rejection for an injected connection", () => {
    seedRun1();
    const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    connection.exec(`
      CREATE TRIGGER unsafe_coordinator_trigger
      AFTER UPDATE OF schema_version ON schema_metadata
      BEGIN SELECT NEW.schema_version; END
    `);

    expect(() => new OrchestrationTransactionCoordinator(connection))
      .toThrow(SqliteWorkflowStoreSchemaCompatibilityError);
    connection.close();
  });

  it("rejects an injected connection at the wrong schema version", () => {
    seedRun1();
    const raw = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    raw.exec("UPDATE schema_metadata SET schema_version = 2 WHERE singleton_id = 1");
    raw.close();

    const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(() => new OrchestrationTransactionCoordinator(connection))
      .toThrow(SqliteWorkflowStoreSchemaCompatibilityError);
    connection.close();
  });

  it("surfaces a typed error when BEGIN IMMEDIATE itself fails", () => {
    seedRun1();
    const blocker = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    blocker.exec("BEGIN IMMEDIATE");

    const connection = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
      timeout: 50,
    });
    const coordinator = new OrchestrationTransactionCoordinator(connection);

    expect(() => coordinator.runInTransaction((ctx) => {
      ctx.execution.createExecution(makeExecution());
    })).toThrow(OrchestrationTransactionBeginError);

    blocker.exec("ROLLBACK");
    blocker.close();
    coordinator.close();
    connection.close();
  });

  it("leaves existing public SqliteWorkflowStore/SqliteExecutionStore APIs functional after coordinator use", () => {
    seedRun1();
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    coordinator.runInTransaction((ctx) => {
      ctx.workflow.updateWorkflowState({
        workflowRunId: "run-1",
        expectedRevision: 1,
        state: makeState("run-1", "running"),
      });
      ctx.execution.createExecution(makeExecution());
    });
    coordinator.close();

    const workflowStore = new SqliteWorkflowStore(databasePath);
    expect(workflowStore.getWorkflowState("run-1").revision).toBe(2);
    workflowStore.close();

    const executionStore = new SqliteExecutionStore(databasePath);
    expect(executionStore.getExecution("execution-1").revision).toBe(1);
    executionStore.close();
  });
});
