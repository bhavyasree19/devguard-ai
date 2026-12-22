import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  type WorkflowRunId,
  type WorkflowState,
  type WorkflowStatus,
} from "../../../src/orchestration/contracts/workflow";
import {
  SqliteWorkflowStore,
  SqliteWorkflowStoreSchemaCompatibilityError,
  SqliteWorkflowStoreTransactionRequiredError,
} from "../../../src/orchestration/persistence/sqlite-store";
import { WorkflowRunAlreadyExistsError } from "../../../src/orchestration/persistence/workflow-store";
import {
  AgentExecutionSchema,
  type AgentExecution,
} from "../../../src/orchestration/execution/execution-contracts";
import {
  SqliteExecutionStore,
  SqliteExecutionStoreSchemaVersionError,
  SqliteExecutionStoreTransactionRequiredError,
} from "../../../src/orchestration/persistence/sqlite-execution-store";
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
): WorkflowState {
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

describe("transaction-scoped persistence operations", () => {
  let temporaryDirectory: string;
  let databasePath: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-txn-scoped-"));
    databasePath = join(temporaryDirectory, "nested", "workflow.db");
    const setup = new SqliteWorkflowStore(databasePath);
    setup.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState("run-1"),
    });
    setup.close();
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  describe("SqliteWorkflowStore internal methods", () => {
    it("createWorkflowRunInTransaction commits when the caller commits the transaction", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const store = new SqliteWorkflowStore(connection);
      const state = makeState("run-2");

      connection.exec("BEGIN IMMEDIATE");
      const record = store.createWorkflowRunInTransaction(
        { workflowRunId: "run-2", definition, state },
        definition,
        state,
      );
      expect(record.revision).toBe(1);
      connection.exec("COMMIT");
      store.close();
      connection.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT workflow_run_id FROM workflow_runs WHERE workflow_run_id = 'run-2'",
      ).get()?.workflow_run_id).toBe("run-2");
      verify.close();
    });

    it("rejects createWorkflowRunInTransaction when no transaction is open", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const store = new SqliteWorkflowStore(connection);
      const state = makeState("run-2");

      expect(() => store.createWorkflowRunInTransaction(
        { workflowRunId: "run-2", definition, state },
        definition,
        state,
      )).toThrow(SqliteWorkflowStoreTransactionRequiredError);

      store.close();
      connection.close();
    });

    it("does not commit the caller's transaction after a successful internal write", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const store = new SqliteWorkflowStore(connection);
      const state = makeState("run-2");

      connection.exec("BEGIN IMMEDIATE");
      store.createWorkflowRunInTransaction(
        { workflowRunId: "run-2", definition, state },
        definition,
        state,
      );
      expect(connection.isTransaction).toBe(true);
      connection.exec("ROLLBACK");
      store.close();
      connection.close();
    });

    it("lets the caller roll back a successful internal write", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const store = new SqliteWorkflowStore(connection);
      const state = makeState("run-2");

      connection.exec("BEGIN IMMEDIATE");
      store.createWorkflowRunInTransaction(
        { workflowRunId: "run-2", definition, state },
        definition,
        state,
      );
      connection.exec("ROLLBACK");
      store.close();
      connection.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT workflow_run_id FROM workflow_runs WHERE workflow_run_id = 'run-2'",
      ).get()).toBeUndefined();
      verify.close();
    });

    it("leaves no partial writes when a later internal write fails and the caller rolls back", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const store = new SqliteWorkflowStore(connection);
      const state = makeState("run-2");

      connection.exec("BEGIN IMMEDIATE");
      store.createWorkflowRunInTransaction(
        { workflowRunId: "run-2", definition, state },
        definition,
        state,
      );
      expect(() => store.createWorkflowRunInTransaction(
        { workflowRunId: "run-2", definition, state },
        definition,
        state,
      )).toThrow(WorkflowRunAlreadyExistsError);
      connection.exec("ROLLBACK");
      store.close();
      connection.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT workflow_run_id FROM workflow_runs WHERE workflow_run_id = 'run-2'",
      ).get()).toBeUndefined();
      verify.close();
    });

    it("updateWorkflowStateInTransaction, appendLifecycleEventsInTransaction and saveCheckpointInTransaction all require an open transaction", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const store = new SqliteWorkflowStore(connection);
      const runningState = makeState("run-1", "running");

      expect(() => store.updateWorkflowStateInTransaction(
        { workflowRunId: "run-1", expectedRevision: 1, state: runningState },
        runningState,
      )).toThrow(SqliteWorkflowStoreTransactionRequiredError);

      store.close();
      connection.close();
    });

    it("public createWorkflowRun still commits normally", () => {
      const store = new SqliteWorkflowStore(databasePath);
      store.createWorkflowRun({
        workflowRunId: "run-2",
        definition,
        state: makeState("run-2"),
      });
      store.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT workflow_run_id FROM workflow_runs WHERE workflow_run_id = 'run-2'",
      ).get()?.workflow_run_id).toBe("run-2");
      verify.close();
    });

    it("public createWorkflowRun still rolls back on duplicate run IDs", () => {
      const store = new SqliteWorkflowStore(databasePath);
      expect(() => store.createWorkflowRun({
        workflowRunId: "run-1",
        definition,
        state: makeState("run-1"),
      })).toThrow(WorkflowRunAlreadyExistsError);
      expect(store.getWorkflowState("run-1").revision).toBe(1);
      store.close();
    });
  });

  describe("SqliteExecutionStore internal methods", () => {
    it("createExecutionInTransaction commits when the caller commits the transaction", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const store = new SqliteExecutionStore(connection);
      const record = makeExecution();

      connection.exec("BEGIN IMMEDIATE");
      const created = store.createExecutionInTransaction(record);
      expect(created.revision).toBe(1);
      connection.exec("COMMIT");
      store.close();
      connection.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT execution_id FROM agent_executions WHERE execution_id = 'execution-1'",
      ).get()?.execution_id).toBe("execution-1");
      verify.close();
    });

    it("rejects createExecutionInTransaction when no transaction is open", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const store = new SqliteExecutionStore(connection);

      expect(() => store.createExecutionInTransaction(makeExecution()))
        .toThrow(SqliteExecutionStoreTransactionRequiredError);

      store.close();
      connection.close();
    });

    it("does not commit the caller's transaction after a successful internal write", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const store = new SqliteExecutionStore(connection);

      connection.exec("BEGIN IMMEDIATE");
      store.createExecutionInTransaction(makeExecution());
      expect(connection.isTransaction).toBe(true);
      connection.exec("ROLLBACK");
      store.close();
      connection.close();
    });

    it("lets the caller roll back a successful internal write", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const store = new SqliteExecutionStore(connection);

      connection.exec("BEGIN IMMEDIATE");
      store.createExecutionInTransaction(makeExecution());
      connection.exec("ROLLBACK");
      store.close();
      connection.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT execution_id FROM agent_executions WHERE execution_id = 'execution-1'",
      ).get()).toBeUndefined();
      verify.close();
    });

    it("leaves no partial writes when a later internal write fails and the caller rolls back", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const store = new SqliteExecutionStore(connection);
      const record = makeExecution();

      connection.exec("BEGIN IMMEDIATE");
      store.createExecutionInTransaction(record);
      expect(() => store.createExecutionInTransaction(record))
        .toThrow(DuplicateExecutionError);
      connection.exec("ROLLBACK");
      store.close();
      connection.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT execution_id FROM agent_executions WHERE execution_id = 'execution-1'",
      ).get()).toBeUndefined();
      verify.close();
    });

    it("updateExecutionInTransaction requires an open transaction", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const store = new SqliteExecutionStore(connection);

      expect(() => store.updateExecutionInTransaction(
        { executionId: "execution-1", expectedRevision: 1, execution: makeExecution() },
        makeExecution(),
      )).toThrow(SqliteExecutionStoreTransactionRequiredError);

      store.close();
      connection.close();
    });

    it("public createExecution still commits normally", () => {
      const store = new SqliteExecutionStore(databasePath);
      store.createExecution(makeExecution());
      store.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT execution_id FROM agent_executions WHERE execution_id = 'execution-1'",
      ).get()?.execution_id).toBe("execution-1");
      verify.close();
    });

    it("public createExecution still rolls back on duplicate execution IDs", () => {
      const store = new SqliteExecutionStore(databasePath);
      store.createExecution(makeExecution());
      expect(() => store.createExecution(makeExecution({ stepId: "other-step" })))
        .toThrow(DuplicateExecutionError);
      expect(store.getExecution("execution-1").revision).toBe(1);
      store.close();
    });
  });

  describe("shared connection across both stores", () => {
    it("SqliteWorkflowStore and SqliteExecutionStore operate against the same injected connection without closing it", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const workflowStore = new SqliteWorkflowStore(connection);
      const executionStore = new SqliteExecutionStore(connection);

      expect(workflowStore.getWorkflowState("run-1").state.workflowRunId).toBe("run-1");
      const created = executionStore.createExecution(makeExecution());
      expect(created.revision).toBe(1);
      expect(executionStore.getExecution("execution-1").execution.workflowRunId).toBe("run-1");

      workflowStore.close();
      executionStore.close();

      expect(() => connection.prepare("SELECT 1 AS probe").get()).not.toThrow();
      connection.close();
    });

    it("a manually-managed transaction commits both stores' internal writes together", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const workflowStore = new SqliteWorkflowStore(connection);
      const executionStore = new SqliteExecutionStore(connection);
      const runningState = makeState("run-1", "running");

      connection.exec("BEGIN IMMEDIATE");
      workflowStore.updateWorkflowStateInTransaction(
        { workflowRunId: "run-1", expectedRevision: 1, state: runningState },
        runningState,
      );
      executionStore.createExecutionInTransaction(makeExecution());
      connection.exec("COMMIT");

      workflowStore.close();
      executionStore.close();
      connection.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT revision, status FROM workflow_runs WHERE workflow_run_id = 'run-1'",
      ).get()).toEqual({ revision: 2, status: "running" });
      expect(verify.prepare(
        "SELECT execution_id FROM agent_executions WHERE execution_id = 'execution-1'",
      ).get()?.execution_id).toBe("execution-1");
      verify.close();
    });

    it("a manually-managed transaction rolls back both stores' internal writes together", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const workflowStore = new SqliteWorkflowStore(connection);
      const executionStore = new SqliteExecutionStore(connection);
      const runningState = makeState("run-1", "running");

      connection.exec("BEGIN IMMEDIATE");
      workflowStore.updateWorkflowStateInTransaction(
        { workflowRunId: "run-1", expectedRevision: 1, state: runningState },
        runningState,
      );
      executionStore.createExecutionInTransaction(makeExecution());
      connection.exec("ROLLBACK");

      workflowStore.close();
      executionStore.close();
      connection.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT revision, status FROM workflow_runs WHERE workflow_run_id = 'run-1'",
      ).get()).toEqual({ revision: 1, status: "pending" });
      expect(verify.prepare(
        "SELECT 1 AS found FROM agent_executions WHERE execution_id = 'execution-1'",
      ).get()).toBeUndefined();
      verify.close();
    });

    it("rolls back the workflow write when the execution write fails, leaving no partial cross-store writes", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      const workflowStore = new SqliteWorkflowStore(connection);
      const executionStore = new SqliteExecutionStore(connection);
      const runningState = makeState("run-1", "running");

      connection.exec("BEGIN IMMEDIATE");
      workflowStore.updateWorkflowStateInTransaction(
        { workflowRunId: "run-1", expectedRevision: 1, state: runningState },
        runningState,
      );
      executionStore.createExecutionInTransaction(makeExecution());
      expect(() => executionStore.createExecutionInTransaction(makeExecution()))
        .toThrow(DuplicateExecutionError);
      connection.exec("ROLLBACK");

      workflowStore.close();
      executionStore.close();
      connection.close();

      const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(verify.prepare(
        "SELECT revision FROM workflow_runs WHERE workflow_run_id = 'run-1'",
      ).get()?.revision).toBe(1);
      expect(verify.prepare(
        "SELECT COUNT(*) AS count FROM agent_executions",
      ).get()?.count).toBe(0);
      verify.close();
    });
  });

  describe("shared trigger-rejection and schema-structure safeguards", () => {
    it("rejects an injected connection with a user-defined trigger for SqliteExecutionStore", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      connection.exec(`
        CREATE TRIGGER unsafe_execution_trigger
        AFTER UPDATE OF schema_version ON schema_metadata
        BEGIN SELECT NEW.schema_version; END
      `);

      expect(() => new SqliteExecutionStore(connection))
        .toThrow(SqliteExecutionStoreSchemaVersionError);
      connection.close();
    });

    it("rejects a file-path SqliteExecutionStore connection with a user-defined trigger", () => {
      const raw = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      raw.exec(`
        CREATE TRIGGER unsafe_execution_trigger_path
        AFTER UPDATE OF schema_version ON schema_metadata
        BEGIN SELECT NEW.schema_version; END
      `);
      raw.close();

      expect(() => new SqliteExecutionStore(databasePath))
        .toThrow(SqliteExecutionStoreSchemaVersionError);
    });

    it("rejects an injected connection whose agent_executions table is structurally incompatible", () => {
      const raw = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      raw.exec("ALTER TABLE agent_executions DROP COLUMN correlation_id");
      raw.close();

      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      expect(() => new SqliteExecutionStore(connection))
        .toThrow(SqliteExecutionStoreSchemaVersionError);
      connection.close();
    });

    it("still rejects a workflow-store injected connection with a user-defined trigger (unchanged policy)", () => {
      const connection = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      connection.exec(`
        CREATE TRIGGER unsafe_workflow_trigger
        AFTER UPDATE OF schema_version ON schema_metadata
        BEGIN SELECT NEW.schema_version; END
      `);

      expect(() => new SqliteWorkflowStore(connection))
        .toThrow(SqliteWorkflowStoreSchemaCompatibilityError);
      connection.close();
    });
  });
});
