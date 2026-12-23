import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import {
  AgentExecutionSchema,
  type AgentExecution,
} from "../../../src/orchestration/execution/execution-contracts";
import {
  CheckpointSchema,
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  type WorkflowRunId,
  type WorkflowState,
  type WorkflowStatus,
} from "../../../src/orchestration/contracts/workflow";
import {
  WorkflowEventSchema,
  type WorkflowEvent,
} from "../../../src/orchestration/contracts/events";
import {
  CheckpointRevisionMismatchError,
  DuplicateEventError,
  DuplicateLifecycleEventError,
  InvalidEventSequenceError,
  TransactionValidationError,
  WorkflowRevisionConflictError,
  WorkflowRunMismatchError,
} from "../../../src/orchestration/persistence/workflow-store";
import {
  CorruptWorkflowStoreDataError,
  SqliteWorkflowStore,
  SqliteWorkflowStoreClosedError,
  SqliteWorkflowStoreInitializationError,
  SqliteWorkflowStoreSchemaCompatibilityError,
} from "../../../src/orchestration/persistence/sqlite-store";
import { SqliteApprovalStore } from "../../../src/orchestration/persistence/sqlite-approval-store";
import { SqliteExecutionStore } from "../../../src/orchestration/persistence/sqlite-execution-store";

const definition = WorkflowDefinitionSchema.parse({
  id: "delivery",
  name: "Delivery",
  version: "1.0.0",
  steps: [
    { id: "analyze", name: "Analyze", agentId: "analyst", dependencies: [] },
  ],
});

function makeState(
  workflowRunId: WorkflowRunId = "run-1",
  status: WorkflowStatus = "pending",
): WorkflowState {
  const timestamp = "2026-12-21T10:00:00Z";
  return WorkflowStateSchema.parse({
    workflowId: "delivery",
    workflowRunId,
    status,
    currentStepId: null,
    nextStepId: status === "pending" ? "analyze" : null,
    completedStepIds: [],
    stepStates: [
      { stepId: "analyze", status: "pending", attemptCount: 0 },
    ],
    pendingApprovalId: status === "awaiting_approval" ? "approval-1" : null,
    startedAt: timestamp,
    updatedAt: status === "completed" || status === "failed" || status === "cancelled"
      ? "2026-12-21T10:00:01Z"
      : timestamp,
    completedAt: status === "completed" || status === "failed" || status === "cancelled"
      ? "2026-12-21T10:00:01Z"
      : undefined,
  });
}

function makeEvent(
  sequence: number,
  eventId = `event-${sequence}`,
  workflowRunId: WorkflowRunId = "run-1",
): WorkflowEvent {
  return WorkflowEventSchema.parse({
    type: "workflow.started",
    eventId,
    workflowId: "delivery",
    workflowRunId,
    sequence,
    timestamp: "2026-12-21T10:00:00Z",
    payload: {},
  });
}

function makeCheckpoint(
  state: WorkflowState,
  stateRevision: number,
  version = 1,
) {
  return CheckpointSchema.parse({
    id: `checkpoint-${version}`,
    workflowId: "delivery",
    workflowRunId: state.workflowRunId,
    version,
    stateRevision,
    state,
    createdAt: "2026-12-21T10:00:01Z",
  });
}

function createMetadataOnlyDatabase(databasePath: string, version = 1): void {
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE schema_metadata (
      singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
      schema_version INTEGER NOT NULL CHECK (schema_version > 0)
    );
    CREATE TABLE preserved_data (value TEXT NOT NULL);
  `);
  database.prepare("INSERT INTO schema_metadata VALUES (1, ?)").run(version);
  database.prepare("INSERT INTO preserved_data VALUES (?)").run("keep-me");
  database.close();
}

function downgradeToVersion1(databasePath: string): void {
  const database = new DatabaseSync(databasePath, {
    enableForeignKeyConstraints: true,
  });
  database.exec("DROP TABLE IF EXISTS debate_sessions");
  database.exec("DROP TABLE IF EXISTS human_selection_approvals");
  database.exec("DROP TABLE IF EXISTS candidate_validation_results");
  database.exec("DROP TABLE IF EXISTS simulation_candidates");
  database.exec("DROP TABLE IF EXISTS simulation_runs");
  database.exec("DROP TABLE IF EXISTS retry_override_approval_audit");
  database.exec("DROP TABLE IF EXISTS retry_override_details");
  database.exec("DROP TABLE IF EXISTS workflow_approvals");
  database.exec("DROP TABLE agent_executions");
  database.prepare(`
    UPDATE schema_metadata SET schema_version = 1 WHERE singleton_id = 1
  `).run();
  database.close();
}

function downgradeToVersion2(databasePath: string): void {
  const database = new DatabaseSync(databasePath, {
    enableForeignKeyConstraints: true,
  });
  database.exec("DROP TABLE IF EXISTS debate_sessions");
  database.exec("DROP TABLE IF EXISTS human_selection_approvals");
  database.exec("DROP TABLE IF EXISTS candidate_validation_results");
  database.exec("DROP TABLE IF EXISTS simulation_candidates");
  database.exec("DROP TABLE IF EXISTS simulation_runs");
  database.exec("DROP TABLE IF EXISTS retry_override_approval_audit");
  database.exec("DROP TABLE IF EXISTS retry_override_details");
  database.exec("DROP TABLE IF EXISTS workflow_approvals");
  database.exec("DROP TABLE agent_executions");
  database.exec(readFileSync(
    resolve(
      process.cwd(),
      "src",
      "orchestration",
      "persistence",
      "migrations",
      "1-to-2.sql",
    ),
    "utf8",
  ));
  database.prepare(`
    UPDATE schema_metadata SET schema_version = 2 WHERE singleton_id = 1
  `).run();
  database.close();
}

function downgradeToVersion3(databasePath: string): void {
  const database = new DatabaseSync(databasePath, {
    enableForeignKeyConstraints: true,
  });
  database.exec("DROP TABLE IF EXISTS debate_sessions");
  database.exec("DROP TABLE IF EXISTS human_selection_approvals");
  database.exec("DROP TABLE IF EXISTS candidate_validation_results");
  database.exec("DROP TABLE IF EXISTS simulation_candidates");
  database.exec("DROP TABLE IF EXISTS simulation_runs");
  database.exec("DROP TABLE IF EXISTS retry_override_approval_audit");
  database.exec("DROP TABLE IF EXISTS retry_override_details");
  database.exec("DROP TABLE IF EXISTS workflow_approvals");
  database.prepare(`
    UPDATE schema_metadata SET schema_version = 3 WHERE singleton_id = 1
  `).run();
  database.close();
}

function downgradeToVersion4(databasePath: string): void {
  const database = new DatabaseSync(databasePath, {
    enableForeignKeyConstraints: true,
  });
  database.exec("DROP TABLE IF EXISTS debate_sessions");
  database.exec("DROP TABLE IF EXISTS human_selection_approvals");
  database.exec("DROP TABLE IF EXISTS candidate_validation_results");
  database.exec("DROP TABLE IF EXISTS simulation_candidates");
  database.exec("DROP TABLE IF EXISTS simulation_runs");
  database.exec("DROP TABLE retry_override_approval_audit");
  database.exec("DROP TABLE retry_override_details");
  database.prepare(`
    UPDATE schema_metadata SET schema_version = 4 WHERE singleton_id = 1
  `).run();
  database.close();
}

function downgradeToVersion5(databasePath: string): void {
  const database = new DatabaseSync(databasePath, {
    enableForeignKeyConstraints: true,
  });
  database.exec("DROP TABLE IF EXISTS debate_sessions");
  database.exec("DROP TABLE IF EXISTS human_selection_approvals");
  database.exec("DROP TABLE IF EXISTS candidate_validation_results");
  database.exec("DROP TABLE IF EXISTS simulation_candidates");
  database.exec("DROP TABLE IF EXISTS simulation_runs");
  database.exec("DROP TABLE retry_override_approval_audit");
  database.prepare(`
    UPDATE schema_metadata SET schema_version = 5 WHERE singleton_id = 1
  `).run();
  database.close();
}

function downgradeToVersion6(databasePath: string): void {
  const database = new DatabaseSync(databasePath, {
    enableForeignKeyConstraints: true,
  });
  database.exec("DROP TABLE IF EXISTS debate_sessions");
  database.exec("DROP TABLE IF EXISTS human_selection_approvals");
  database.exec("DROP TABLE IF EXISTS candidate_validation_results");
  database.exec("DROP TABLE IF EXISTS simulation_candidates");
  database.exec("DROP TABLE IF EXISTS simulation_runs");
  database.prepare(`
    UPDATE schema_metadata SET schema_version = 6 WHERE singleton_id = 1
  `).run();
  database.close();
}

function installCommentOnlyWorkflowStatusConstraint(databasePath: string): void {
  const database = new DatabaseSync(databasePath, {
    enableForeignKeyConstraints: true,
  });
  database.exec("PRAGMA foreign_keys = OFF");
  database.exec(`
    DROP INDEX workflow_runs_recoverable;
    CREATE TABLE workflow_runs_replacement (
      workflow_run_id TEXT PRIMARY KEY NOT NULL,
      workflow_id TEXT NOT NULL,
      definition_json TEXT NOT NULL,
      state_json TEXT NOT NULL,
      status TEXT NOT NULL, -- CHECK (STATUS IN ('pending', 'running', 'awaiting_approval', 'completed', 'failed', 'cancelled'))
      revision INTEGER NOT NULL CHECK (revision >= 1),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO workflow_runs_replacement
      SELECT workflow_run_id, workflow_id, definition_json, state_json,
             status, revision, created_at, updated_at
      FROM workflow_runs;
    DROP TABLE workflow_runs;
    ALTER TABLE workflow_runs_replacement RENAME TO workflow_runs;
    CREATE INDEX workflow_runs_recoverable ON workflow_runs(status, updated_at);
    PRAGMA foreign_keys = ON;
  `);
  database.close();
}

function initializeInWorker(
  storeModulePath: string,
  databasePath: string,
): Promise<void> {
  const source = `
    const { parentPort, workerData } = require("node:worker_threads");
    try {
      const { SqliteWorkflowStore } = require(workerData.storeModulePath);
      const store = new SqliteWorkflowStore(workerData.databasePath);
      store.close();
      parentPort.postMessage({ ok: true });
    } catch (error) {
      parentPort.postMessage({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  `;
  const worker = new Worker(source, {
    eval: true,
    workerData: { storeModulePath, databasePath },
  });
  return new Promise((resolvePromise, rejectPromise) => {
    worker.once("message", (result: { ok: boolean; message?: string }) => {
      if (result.ok) resolvePromise();
      else rejectPromise(new Error(result.message ?? "Worker initialization failed"));
    });
    worker.once("error", rejectPromise);
    worker.once("exit", (code) => {
      if (code !== 0) rejectPromise(new Error(`Worker exited with code ${code}`));
    });
  });
}

interface RawExecutionRow {
  executionId: string;
  workflowRunId: string;
  stepId: string;
  agentId: string;
  parentExecutionId: string | null;
  correlationId: string;
  attempt: number;
  isRetry: number;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  executionJson: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

function rawExecutionRow(
  executionId: string,
  overrides: Partial<RawExecutionRow> = {},
): RawExecutionRow {
  return {
    executionId,
    workflowRunId: "run-1",
    stepId: "analyze",
    agentId: "agent-1",
    parentExecutionId: null,
    correlationId: `correlation-${executionId}`,
    attempt: 1,
    isRetry: 0,
    status: "pending",
    startedAt: null,
    completedAt: null,
    executionJson: "{}",
    revision: 1,
    createdAt: "2026-12-21T10:00:00.000Z",
    updatedAt: "2026-12-21T10:00:00.000Z",
    ...overrides,
  };
}

function insertRawExecution(database: DatabaseSync, row: RawExecutionRow): void {
  database.prepare(`
    INSERT INTO agent_executions (
      execution_id, workflow_run_id, step_id, agent_id, parent_execution_id,
      correlation_id, attempt, is_retry, status, started_at, completed_at,
      execution_json, revision, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.executionId,
    row.workflowRunId,
    row.stepId,
    row.agentId,
    row.parentExecutionId,
    row.correlationId,
    row.attempt,
    row.isRetry,
    row.status,
    row.startedAt,
    row.completedAt,
    row.executionJson,
    row.revision,
    row.createdAt,
    row.updatedAt,
  );
}

describe("SQLite WorkflowStore integration", () => {
  let temporaryDirectory: string;
  let databasePath: string;
  let store: SqliteWorkflowStore;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-sqlite-"));
    databasePath = join(temporaryDirectory, "nested", "workflow.db");
    store = new SqliteWorkflowStore(databasePath);
  });

  afterEach(() => {
    store.close();
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("creates the database, initializes schema version, WAL and durability pragmas", () => {
    expect(store.databasePath).toBe(databasePath);
    const database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
    });
    expect(database.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(7);
    expect(database.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'retry_override_details'
    `).get()).toBeDefined();
    expect(database.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    expect(database.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    expect(database.prepare("PRAGMA synchronous").get()?.synchronous).toBe(2);
    database.close();
  });

  it("migrates schema version 6 to 7 without changing workflow data", () => {
    store.createWorkflowRun({
      workflowRunId: "run-v6-to-v7",
      definition,
      state: makeState("run-v6-to-v7"),
    });
    const stateBefore = store.getWorkflowState("run-v6-to-v7");
    store.close();
    downgradeToVersion6(databasePath);

    const migrated = new SqliteWorkflowStore(databasePath);
    expect(migrated.getWorkflowState("run-v6-to-v7")).toEqual(stateBefore);
    migrated.close();

    const verify = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(verify.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(7);
    for (const table of [
      "simulation_runs",
      "simulation_candidates",
      "candidate_validation_results",
      "human_selection_approvals",
      "debate_sessions",
    ]) {
      expect(verify.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      ).get(table)).toBeDefined();
    }
    expect(verify.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    verify.close();

    const reopened = new SqliteWorkflowStore(databasePath);
    reopened.close();
  });

  it("reopens a valid initialized version-6 database", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    store.close();

    store = new SqliteWorkflowStore(databasePath);
    expect(store.getWorkflowState("run-1").state.workflowRunId).toBe("run-1");
  });

  describe("shared connection ownership", () => {
    it("closes its own connection when constructed from a file path", () => {
      store.close();
      expect(() => store.getWorkflowState("run-1"))
        .toThrow(SqliteWorkflowStoreClosedError);

      const probe = new DatabaseSync(databasePath, {
        enableForeignKeyConstraints: true,
        timeout: 200,
      });
      expect(() => probe.exec("BEGIN IMMEDIATE")).not.toThrow();
      probe.exec("ROLLBACK");
      probe.close();
    });

    it("accepts an injected, already-initialized version-4 DatabaseSync connection", () => {
      store.createWorkflowRun({
        workflowRunId: "run-1",
        definition,
        state: makeState(),
      });
      store.close();

      const connection = new DatabaseSync(databasePath, {
        enableForeignKeyConstraints: true,
      });
      const injectedStore = new SqliteWorkflowStore(connection);
      expect(injectedStore.getWorkflowState("run-1").state.workflowRunId).toBe("run-1");
      injectedStore.createWorkflowRun({
        workflowRunId: "run-2",
        definition,
        state: makeState("run-2"),
      });
      expect(connection.prepare(
        "SELECT workflow_run_id FROM workflow_runs WHERE workflow_run_id = 'run-2'",
      ).get()?.workflow_run_id).toBe("run-2");

      injectedStore.close();
      connection.close();
    });

    it("never closes an injected connection when the store is closed", () => {
      store.close();
      const connection = new DatabaseSync(databasePath, {
        enableForeignKeyConstraints: true,
      });
      const injectedStore = new SqliteWorkflowStore(connection);
      injectedStore.close();

      expect(() => connection.exec("BEGIN IMMEDIATE")).not.toThrow();
      connection.exec("ROLLBACK");
      connection.close();
    });

    it("rejects operations after close() on an injected-connection store without closing the connection", () => {
      store.close();
      const connection = new DatabaseSync(databasePath, {
        enableForeignKeyConstraints: true,
      });
      const injectedStore = new SqliteWorkflowStore(connection);
      injectedStore.close();

      expect(() => injectedStore.getWorkflowState("run-1"))
        .toThrow(SqliteWorkflowStoreClosedError);
      expect(() => connection.prepare("SELECT 1 AS probe").get()).not.toThrow();
      connection.close();
    });

    it("does not change journal_mode or synchronous pragmas on an injected connection", () => {
      store.close();
      const connection = new DatabaseSync(databasePath, {
        enableForeignKeyConstraints: true,
      });
      connection.exec("PRAGMA journal_mode = DELETE");
      connection.exec("PRAGMA synchronous = OFF");
      const journalModeBefore = connection.prepare("PRAGMA journal_mode").get()?.journal_mode;
      const synchronousBefore = connection.prepare("PRAGMA synchronous").get()?.synchronous;

      const injectedStore = new SqliteWorkflowStore(connection);

      expect(connection.prepare("PRAGMA journal_mode").get()?.journal_mode)
        .toBe(journalModeBefore);
      expect(connection.prepare("PRAGMA synchronous").get()?.synchronous)
        .toBe(synchronousBefore);

      injectedStore.close();
      connection.close();
    });

    it("enables and verifies foreign-key enforcement on an injected connection", () => {
      store.close();
      const connection = new DatabaseSync(databasePath);
      connection.exec("PRAGMA foreign_keys = OFF");
      expect(connection.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(0);

      const injectedStore = new SqliteWorkflowStore(connection);
      expect(connection.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);

      injectedStore.close();
      connection.close();
    });

    it("rejects an injected connection at the wrong schema version", () => {
      store.close();
      downgradeToVersion1(databasePath);
      const connection = new DatabaseSync(databasePath, {
        enableForeignKeyConstraints: true,
      });

      expect(() => new SqliteWorkflowStore(connection))
        .toThrow(SqliteWorkflowStoreSchemaCompatibilityError);
      expect(() => connection.prepare("SELECT 1 AS probe").get()).not.toThrow();
      connection.close();
    });

    it("rejects an injected connection with no schema_metadata table", () => {
      const emptyPath = join(temporaryDirectory, "uninitialized.db");
      const connection = new DatabaseSync(emptyPath, {
        enableForeignKeyConstraints: true,
      });
      connection.exec("CREATE TABLE unrelated_table (value TEXT NOT NULL)");

      expect(() => new SqliteWorkflowStore(connection))
        .toThrow(SqliteWorkflowStoreSchemaCompatibilityError);
      expect(connection.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'unrelated_table'",
      ).get()?.name).toBe("unrelated_table");
      connection.close();
    });

    it("resolves databasePath for an injected connection from PRAGMA database_list", () => {
      store.close();
      const connection = new DatabaseSync(databasePath, {
        enableForeignKeyConstraints: true,
      });
      const injectedStore = new SqliteWorkflowStore(connection);
      expect(injectedStore.databasePath).toBe(resolve(databasePath));
      injectedStore.close();
      connection.close();
    });
  });

  it("migrates a complete v1 database without changing workflow data or revisions", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    store.updateWorkflowState({
      workflowRunId: "run-1",
      expectedRevision: 1,
      state: makeState("run-1", "running"),
    });
    store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 1,
      events: [makeEvent(1), makeEvent(2)],
    });
    const checkpoint = makeCheckpoint(makeState("run-1", "running"), 2);
    store.saveCheckpoint({ checkpoint, expectedRevision: 2 });
    const stateBefore = store.getWorkflowState("run-1");
    const eventsBefore = store.getLifecycleEvents("run-1", 0);
    const checkpointBefore = store.getLatestCheckpoint("run-1");

    store.close();
    downgradeToVersion1(databasePath);
    store = new SqliteWorkflowStore(databasePath);

    expect(store.getWorkflowState("run-1")).toEqual(stateBefore);
    expect(store.getLifecycleEvents("run-1", 0)).toEqual(eventsBefore);
    expect(store.getLatestCheckpoint("run-1")).toEqual(checkpointBefore);
    const database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
    });
    expect(database.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(7);
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    database.close();
  });

  it("migrates v2 execution rows to v3 without changing their lineage or revisions", () => {
    const v2Path = join(temporaryDirectory, "populated-v2.db");
    const initialStore = new SqliteWorkflowStore(v2Path);
    initialStore.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    initialStore.close();
    downgradeToVersion2(v2Path);

    const setup = new DatabaseSync(v2Path, {
      enableForeignKeyConstraints: true,
    });
    insertRawExecution(setup, rawExecutionRow("retry-parent", {
      status: "failed",
    }));
    insertRawExecution(setup, rawExecutionRow("retry-child", {
      parentExecutionId: "retry-parent",
      attempt: 2,
      isRetry: 1,
    }));
    const executionsBefore = setup.prepare(`
      SELECT * FROM agent_executions ORDER BY execution_id
    `).all();
    setup.close();

    const upgraded = new SqliteWorkflowStore(v2Path);
    upgraded.close();
    const verify = new DatabaseSync(v2Path, {
      enableForeignKeyConstraints: true,
    });
    expect(verify.prepare(`
      SELECT schema_version FROM schema_metadata WHERE singleton_id = 1
    `).get()?.schema_version).toBe(7);
    expect(verify.prepare(`
      SELECT * FROM agent_executions ORDER BY execution_id
    `).all()).toEqual(executionsBefore);
    expect(verify.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    verify.close();
  });

  it("rolls back v2-to-v3 migration when existing execution rows violate retry checks", () => {
    const v2Path = join(temporaryDirectory, "invalid-v2-execution.db");
    const initialStore = new SqliteWorkflowStore(v2Path);
    initialStore.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    initialStore.close();
    downgradeToVersion2(v2Path);
    const setup = new DatabaseSync(v2Path, {
      enableForeignKeyConstraints: true,
    });
    insertRawExecution(setup, rawExecutionRow("invalid-retry", {
      isRetry: 1,
    }));
    const executionBefore = setup.prepare(`
      SELECT * FROM agent_executions WHERE execution_id = 'invalid-retry'
    `).get();
    setup.close();

    expect(() => new SqliteWorkflowStore(v2Path)).toThrow();

    const verify = new DatabaseSync(v2Path);
    expect(verify.prepare(`
      SELECT schema_version FROM schema_metadata WHERE singleton_id = 1
    `).get()?.schema_version).toBe(2);
    expect(verify.prepare(`
      SELECT * FROM agent_executions WHERE execution_id = 'invalid-retry'
    `).get()).toEqual(executionBefore);
    expect(verify.prepare(`
      SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'agent_executions_v3'
    `).get()).toBeUndefined();
    verify.close();
  });

  it("migrates a complete v3 database through v6 and preserves workflow data", () => {
    const v3Path = join(temporaryDirectory, "v3.db");
    const initialStore = new SqliteWorkflowStore(v3Path);
    initialStore.createWorkflowRun({
      workflowRunId: "run-v3",
      definition,
      state: makeState("run-v3"),
    });
    initialStore.close();
    downgradeToVersion3(v3Path);

    const migrated = new SqliteWorkflowStore(v3Path);
    expect(migrated.getWorkflowState("run-v3").revision).toBe(1);
    migrated.close();

    const verify = new DatabaseSync(v3Path);
    expect(verify.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(7);
    expect(verify.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'workflow_approvals'
    `).get()).toBeDefined();
    verify.close();
  });

  it("migrates schema v4 through v6 without changing workflows, approvals, executions, or lineage", () => {
    const v4Path = join(temporaryDirectory, "v4.db");
    const initialStore = new SqliteWorkflowStore(v4Path);
    initialStore.createWorkflowRun({
      workflowRunId: "run-v4",
      definition,
      state: makeState("run-v4"),
    });

    const stateBefore = initialStore.getWorkflowState("run-v4");
    initialStore.close();

    const executions = new SqliteExecutionStore(v4Path);
    const failedAttempt = AgentExecutionSchema.parse({
      executionId: "failed-v4",
      workflowRunId: "run-v4",
      stepId: "analyze",
      agentId: "analyst",
      correlationId: "correlation-v4",
      attempt: 1,
      isRetry: false,
      status: "pending",
      input: { task: "migration preservation" },
    });
    executions.createExecution(failedAttempt);
    const runningFailure = AgentExecutionSchema.parse({
      ...failedAttempt,
      status: "running",
      startedAt: "2026-12-22T10:00:00.000Z",
    });
    executions.updateExecution({
      executionId: failedAttempt.executionId,
      expectedRevision: 1,
      execution: runningFailure,
    });
    const failed = AgentExecutionSchema.parse({
      ...runningFailure,
      status: "failed",
      completedAt: "2026-12-22T10:00:01.000Z",
      error: { code: "MIGRATION_FIXTURE_FAILURE", message: "Failed parent attempt" },
    });
    executions.updateExecution({
      executionId: failedAttempt.executionId,
      expectedRevision: 2,
      execution: failed,
    });

    const retryAttempt: AgentExecution = AgentExecutionSchema.parse({
      ...failedAttempt,
      executionId: "retry-v4",
      parentExecutionId: failedAttempt.executionId,
      attempt: 2,
      isRetry: true,
      status: "pending",
    });
    executions.createExecution(retryAttempt);
    const runningRetry = AgentExecutionSchema.parse({
      ...retryAttempt,
      status: "running",
      startedAt: "2026-12-22T10:01:00.000Z",
    });
    executions.updateExecution({
      executionId: retryAttempt.executionId,
      expectedRevision: 1,
      execution: runningRetry,
    });
    const succeededRetry = AgentExecutionSchema.parse({
      ...runningRetry,
      status: "succeeded",
      completedAt: "2026-12-22T10:01:01.000Z",
      output: { preserved: true },
    });
    executions.updateExecution({
      executionId: retryAttempt.executionId,
      expectedRevision: 2,
      execution: succeededRetry,
    });
    executions.close();

    const approvalDatabase = new DatabaseSync(v4Path, {
      enableForeignKeyConstraints: true,
    });
    const approvals = new SqliteApprovalStore(approvalDatabase);
    approvals.request({
      approvalId: "approval-v4",
      workflowRunId: "run-v4",
      stepId: "analyze",
      reason: "Preserve this approval through migration",
      requestedBy: "migration-test",
      requestedAt: "2026-12-22T10:02:00.000Z",
      expiresAt: "2026-12-24T10:02:00.000Z",
    });
    approvals.decide({
      approvalId: "approval-v4",
      outcome: "approved",
      decidedBy: "migration-test-approver",
      decidedAt: "2026-12-22T10:03:00.000Z",
    });
    approvalDatabase.close();

    downgradeToVersion4(v4Path);

    const readSnapshot = (path: string) => {
      const database = new DatabaseSync(path, { readOnly: true });
      try {
        return {
          workflows: database.prepare(
            "SELECT * FROM workflow_runs WHERE workflow_run_id = 'run-v4'",
          ).all(),
          executions: database.prepare(
            "SELECT * FROM agent_executions WHERE workflow_run_id = 'run-v4' ORDER BY attempt",
          ).all(),
          approvals: database.prepare(
            "SELECT * FROM workflow_approvals WHERE workflow_run_id = 'run-v4'",
          ).all(),
        };
      } finally {
        database.close();
      }
    };
    const snapshotBefore = readSnapshot(v4Path);

    const migrated = new SqliteWorkflowStore(v4Path);
    expect(migrated.getWorkflowState("run-v4")).toEqual(stateBefore);
    migrated.close();
    const verify = new DatabaseSync(v4Path);
    expect(verify.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(7);
    expect(verify.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'retry_override_details'
    `).get()).toBeDefined();
    expect(readSnapshot(v4Path)).toEqual(snapshotBefore);
    expect(verify.prepare(
      "SELECT COUNT(*) AS count FROM retry_override_details",
    ).get()?.count).toBe(0);
    expect(verify.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const overrideForeignKeys = verify.prepare(
      'PRAGMA foreign_key_list("retry_override_details")',
    ).all();
    expect(overrideForeignKeys.map((row) => row.table)).toContain("workflow_approvals");
    expect(overrideForeignKeys.map((row) => row.table)).toContain("agent_executions");
    expect(verify.prepare('PRAGMA index_list("retry_override_details")').all()
      .some((index) => index.unique === 1)).toBe(true);
    expect(verify.prepare(`
      SELECT parent_execution_id FROM agent_executions WHERE execution_id = 'retry-v4'
    `).get()?.parent_execution_id).toBe("failed-v4");
    verify.close();

    const reopened = new SqliteWorkflowStore(v4Path);
    expect(reopened.getWorkflowState("run-v4")).toEqual(stateBefore);
    reopened.close();
    expect(readSnapshot(v4Path)).toEqual(snapshotBefore);
    const reopenedDatabase = new DatabaseSync(v4Path, { readOnly: true });
    expect(reopenedDatabase.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(7);
    reopenedDatabase.close();
  });

  it("migrates schema v5 to v6 additively without changing retained records", () => {
    const v5Path = join(temporaryDirectory, "v5-additive.db");
    const initialStore = new SqliteWorkflowStore(v5Path);
    initialStore.createWorkflowRun({
      workflowRunId: "run-v5",
      definition,
      state: makeState("run-v5"),
    });
    const stateBefore = initialStore.getWorkflowState("run-v5");
    initialStore.close();

    const executions = new SqliteExecutionStore(v5Path);
    const pendingExecution = AgentExecutionSchema.parse({
      executionId: "failed-v5",
      workflowRunId: "run-v5",
      stepId: "analyze",
      agentId: "analyst",
      correlationId: "correlation-v5",
      attempt: 1,
      isRetry: false,
      status: "pending",
      input: { task: "preserve schema-v5 history" },
    });
    executions.createExecution(pendingExecution);
    const runningExecution = AgentExecutionSchema.parse({
      ...pendingExecution,
      status: "running",
      startedAt: "2026-12-22T10:00:00.000Z",
    });
    executions.updateExecution({
      executionId: pendingExecution.executionId,
      expectedRevision: 1,
      execution: runningExecution,
    });
    const failedExecution = AgentExecutionSchema.parse({
      ...runningExecution,
      status: "failed",
      completedAt: "2026-12-22T10:00:01.000Z",
      error: { code: "ORIGINAL_FAILURE", message: "Must remain unchanged" },
    });
    executions.updateExecution({
      executionId: failedExecution.executionId,
      expectedRevision: 2,
      execution: failedExecution,
    });
    executions.close();

    const snapshotBefore = (): unknown => {
      const database = new DatabaseSync(v5Path, { readOnly: true });
      try {
        return {
          workflow: database.prepare(
            "SELECT * FROM workflow_runs WHERE workflow_run_id = 'run-v5'",
          ).all(),
          execution: database.prepare(
            "SELECT * FROM agent_executions WHERE execution_id = 'failed-v5'",
          ).all(),
        };
      } finally {
        database.close();
      }
    };
    const recordsBefore = snapshotBefore();
    downgradeToVersion5(v5Path);

    const migrated = new SqliteWorkflowStore(v5Path);
    expect(migrated.getWorkflowState("run-v5")).toEqual(stateBefore);
    migrated.close();
    const verify = new DatabaseSync(v5Path, { readOnly: true });
    expect(verify.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(7);
    expect(verify.prepare(
      "SELECT COUNT(*) AS count FROM retry_override_approval_audit",
    ).get()?.count).toBe(0);
    expect(verify.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    verify.close();
    expect(snapshotBefore()).toEqual(recordsBefore);
  });

  it("rolls back v4-to-v5 DDL and version metadata when migration is interrupted", () => {
    const interruptedPath = join(temporaryDirectory, "interrupted-v4.db");
    const initialStore = new SqliteWorkflowStore(interruptedPath);
    initialStore.createWorkflowRun({
      workflowRunId: "run-interrupted",
      definition,
      state: makeState("run-interrupted"),
    });
    const stateBefore = initialStore.getWorkflowState("run-interrupted");
    initialStore.close();
    downgradeToVersion4(interruptedPath);

    const setup = new DatabaseSync(interruptedPath);
    setup.exec(`
      CREATE INDEX retry_override_details_by_execution
      ON workflow_runs(workflow_id)
    `);
    setup.close();

    expect(() => new SqliteWorkflowStore(interruptedPath)).toThrow();

    const verify = new DatabaseSync(interruptedPath, {
      enableForeignKeyConstraints: true,
    });
    expect(verify.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(4);
    expect(verify.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'retry_override_details'
    `).get()).toBeUndefined();
    expect(verify.prepare(
      "SELECT state_json FROM workflow_runs WHERE workflow_run_id = 'run-interrupted'",
    ).get()?.state_json).toBe(JSON.stringify(stateBefore.state));
    expect(verify.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    verify.close();
  });

  it("rolls back migration DDL and metadata when migration execution fails", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    const stateBefore = store.getWorkflowState("run-1");
    store.close();
    downgradeToVersion1(databasePath);

    const setup = new DatabaseSync(databasePath);
    setup.exec(`
      CREATE INDEX agent_executions_by_workflow ON workflow_runs(workflow_id)
    `);
    setup.close();

    expect(() => new SqliteWorkflowStore(databasePath)).toThrow();

    const verify = new DatabaseSync(databasePath);
    expect(verify.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(1);
    expect(verify.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'agent_executions'
    `).get()).toBeUndefined();
    expect(verify.prepare(
      "SELECT state_json FROM workflow_runs WHERE workflow_run_id = ?",
    ).get("run-1")?.state_json).toBe(JSON.stringify(stateBefore.state));
    expect(verify.prepare(`
      SELECT tbl_name FROM sqlite_schema
      WHERE type = 'index' AND name = 'agent_executions_by_workflow'
    `).get()?.tbl_name).toBe("workflow_runs");
    verify.close();
  });

  it("rejects a v1 CHECK constraint spoofed by a SQL comment", () => {
    const malformedPath = join(temporaryDirectory, "comment-spoof.db");
    const malformedStore = new SqliteWorkflowStore(malformedPath);
    malformedStore.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    malformedStore.close();
    downgradeToVersion1(malformedPath);
    installCommentOnlyWorkflowStatusConstraint(malformedPath);

    expect(() => new SqliteWorkflowStore(malformedPath))
      .toThrow(SqliteWorkflowStoreSchemaCompatibilityError);
    const verify = new DatabaseSync(malformedPath);
    expect(verify.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(1);
    expect(verify.prepare(
      "SELECT workflow_run_id FROM workflow_runs",
    ).get()?.workflow_run_id).toBe("run-1");
    expect(verify.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'agent_executions'
    `).get()).toBeUndefined();
    verify.close();
  });

  const triggerFixtures = [
    {
      name: "metadata trigger that deletes workflows",
      ddl: `CREATE TRIGGER unsafe_delete_workflows
        AFTER UPDATE OF schema_version ON schema_metadata
        WHEN NEW.schema_version = 2
        BEGIN DELETE FROM workflow_runs; END`,
      triggerName: "unsafe_delete_workflows",
    },
    {
      name: "metadata trigger that modifies events",
      ddl: `CREATE TRIGGER unsafe_modify_events
        AFTER UPDATE OF schema_version ON schema_metadata
        WHEN NEW.schema_version = 2
        BEGIN UPDATE workflow_events SET event_json = '{}'; END`,
      triggerName: "unsafe_modify_events",
    },
    {
      name: "workflow run trigger",
      ddl: `CREATE TRIGGER unsafe_workflow_run_update
        AFTER UPDATE ON workflow_runs
        BEGIN DELETE FROM workflow_checkpoints; END`,
      triggerName: "unsafe_workflow_run_update",
    },
    {
      name: "otherwise harmless trigger",
      ddl: `CREATE TRIGGER harmless_schema_metadata
        AFTER UPDATE OF schema_version ON schema_metadata
        BEGIN SELECT NEW.schema_version; END`,
      triggerName: "harmless_schema_metadata",
    },
  ] as const;

  for (const fixture of triggerFixtures) {
    it(`rejects ${fixture.name} without modifying the v1 database`, () => {
      const triggerPath = join(temporaryDirectory, `${fixture.triggerName}.db`);
      const fixtureStore = new SqliteWorkflowStore(triggerPath);
      fixtureStore.createWorkflowRun({
        workflowRunId: "run-1",
        definition,
        state: makeState(),
      });
      fixtureStore.updateWorkflowState({
        workflowRunId: "run-1",
        expectedRevision: 1,
        state: makeState("run-1", "running"),
      });
      fixtureStore.appendLifecycleEvents({
        workflowRunId: "run-1",
        expectedNextSequence: 1,
        events: [makeEvent(1), makeEvent(2)],
      });
      fixtureStore.saveCheckpoint({
        checkpoint: makeCheckpoint(makeState("run-1", "running"), 2),
        expectedRevision: 2,
      });
      fixtureStore.close();
      downgradeToVersion1(triggerPath);

      const setup = new DatabaseSync(triggerPath);
      const before = {
        metadata: setup.prepare("SELECT * FROM schema_metadata").all(),
        runs: setup.prepare("SELECT * FROM workflow_runs").all(),
        events: setup.prepare(`
          SELECT * FROM workflow_events ORDER BY sequence
        `).all(),
        checkpoints: setup.prepare(`
          SELECT * FROM workflow_checkpoints ORDER BY version
        `).all(),
        indexes: setup.prepare(`
          SELECT name, tbl_name, sql FROM sqlite_schema
          WHERE type = 'index' AND tbl_name IN (
            'workflow_runs', 'workflow_events', 'workflow_checkpoints'
          )
          ORDER BY name
        `).all(),
      };
      setup.exec(fixture.ddl);
      setup.close();

      expect(() => new SqliteWorkflowStore(triggerPath))
        .toThrow(SqliteWorkflowStoreSchemaCompatibilityError);

      const verify = new DatabaseSync(triggerPath);
      expect(verify.prepare("SELECT * FROM schema_metadata").all()).toEqual(before.metadata);
      expect(verify.prepare("SELECT * FROM workflow_runs").all()).toEqual(before.runs);
      expect(verify.prepare(`
        SELECT * FROM workflow_events ORDER BY sequence
      `).all()).toEqual(before.events);
      expect(verify.prepare(`
        SELECT * FROM workflow_checkpoints ORDER BY version
      `).all()).toEqual(before.checkpoints);
      expect(verify.prepare(`
        SELECT name, tbl_name, sql FROM sqlite_schema
        WHERE type = 'index' AND tbl_name IN (
          'workflow_runs', 'workflow_events', 'workflow_checkpoints'
        )
        ORDER BY name
      `).all()).toEqual(before.indexes);
      expect(verify.prepare(`
        SELECT name FROM sqlite_schema
        WHERE type = 'trigger' AND name = ?
      `).get(fixture.triggerName)).toBeDefined();
      expect(verify.prepare(`
        SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name = 'agent_executions'
      `).get()).toBeUndefined();
      verify.close();
    });
  }

  it("serializes concurrent initializers so only one applies migration", async () => {
    store.close();
    downgradeToVersion1(databasePath);
    const storeModulePath = resolve(
      process.cwd(),
      "dist",
      "orchestration",
      "persistence",
      "sqlite-store.js",
    );

    await Promise.all([
      initializeInWorker(storeModulePath, databasePath),
      initializeInWorker(storeModulePath, databasePath),
    ]);

    store = new SqliteWorkflowStore(databasePath);
    const database = new DatabaseSync(databasePath);
    expect(database.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(7);
    expect(database.prepare(`
      SELECT COUNT(*) AS count FROM sqlite_master
      WHERE type = 'table' AND name = 'agent_executions'
    `).get()?.count).toBe(1);
    database.close();
  });

  it("rejects version-1 metadata with missing workflow tables without changing existing data", () => {
    const incompletePath = join(temporaryDirectory, "metadata-only.db");
    createMetadataOnlyDatabase(incompletePath);

    expect(() => new SqliteWorkflowStore(incompletePath))
      .toThrow(SqliteWorkflowStoreSchemaCompatibilityError);

    const database = new DatabaseSync(incompletePath);
    expect(database.prepare(
      "SELECT value FROM preserved_data",
    ).get()?.value).toBe("keep-me");
    expect(database.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(1);
    expect(database.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workflow_runs'
    `).get()).toBeUndefined();
    database.close();
  });

  it("rejects a version-1 workflow table with a missing required column", () => {
    const incompletePath = join(temporaryDirectory, "missing-column.db");
    const incompleteStore = new SqliteWorkflowStore(incompletePath);
    incompleteStore.close();
    downgradeToVersion1(incompletePath);

    const database = new DatabaseSync(incompletePath);
    database.exec(`
      DROP INDEX workflow_runs_recoverable;
      ALTER TABLE workflow_runs DROP COLUMN updated_at;
    `);
    database.close();

    expect(() => new SqliteWorkflowStore(incompletePath))
      .toThrow(SqliteWorkflowStoreSchemaCompatibilityError);
    const verify = new DatabaseSync(incompletePath);
    expect(verify.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(1);
    expect(verify.prepare(
      "SELECT name FROM pragma_table_info('workflow_runs') WHERE name = 'updated_at'",
    ).get()).toBeUndefined();
    verify.close();
  });

  it("rejects and preserves unexpected application tables during migration", () => {
    const unexpectedPath = join(temporaryDirectory, "unexpected-table.db");
    const initialStore = new SqliteWorkflowStore(unexpectedPath);
    initialStore.close();
    downgradeToVersion1(unexpectedPath);
    const database = new DatabaseSync(unexpectedPath);
    database.exec("CREATE TABLE custom_data (value TEXT NOT NULL)");
    database.prepare("INSERT INTO custom_data(value) VALUES (?)").run("preserve");
    database.close();

    expect(() => new SqliteWorkflowStore(unexpectedPath))
      .toThrow(SqliteWorkflowStoreSchemaCompatibilityError);
    const verify = new DatabaseSync(unexpectedPath);
    expect(verify.prepare(
      "SELECT value FROM custom_data",
    ).get()?.value).toBe("preserve");
    expect(verify.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(1);
    expect(verify.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'agent_executions'
    `).get()).toBeUndefined();
    verify.close();
  });

  it("continues rejecting unsupported schema versions without changing the database", () => {
    const unsupportedPath = join(temporaryDirectory, "unsupported-version.db");
    const unsupportedStore = new SqliteWorkflowStore(unsupportedPath);
    unsupportedStore.close();

    const database = new DatabaseSync(unsupportedPath);
    database.prepare(
      "UPDATE schema_metadata SET schema_version = 8 WHERE singleton_id = 1",
    ).run();
    const tablesBefore = database.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
    `).all().map((row) => row.name);
    database.close();

    expect(() => new SqliteWorkflowStore(unsupportedPath))
      .toThrow(SqliteWorkflowStoreInitializationError);
    const verify = new DatabaseSync(unsupportedPath);
    expect(verify.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get()?.schema_version).toBe(8);
    expect(verify.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
    `).all().map((row) => row.name)).toEqual(tablesBefore);
    verify.close();
  });

  it("copies the compiled schema and initializes from project and isolated deployments", () => {
    const projectRoot = process.cwd();
    const compiledSchema = resolve(
      projectRoot,
      "dist",
      "orchestration",
      "persistence",
      "schema.sql",
    );
    const compiledMigration = resolve(
      projectRoot,
      "dist",
      "orchestration",
      "persistence",
      "migrations",
      "1-to-2.sql",
    );
    const compiledRetryMigration = resolve(
      projectRoot,
      "dist",
      "orchestration",
      "persistence",
      "migrations",
      "2-to-3.sql",
    );
    const compiledRetryOverrideMigration = resolve(
      projectRoot,
      "dist",
      "orchestration",
      "persistence",
      "migrations",
      "4-to-5.sql",
    );
    const compiledSimulationMigration = resolve(
      projectRoot,
      "dist",
      "orchestration",
      "persistence",
      "migrations",
      "6-to-7.sql",
    );
    const compiledOrchestration = resolve(projectRoot, "dist", "orchestration");
    expect(existsSync(compiledSchema)).toBe(true);
    expect(existsSync(compiledMigration)).toBe(true);
    expect(existsSync(compiledRetryMigration)).toBe(true);
    expect(existsSync(compiledRetryOverrideMigration)).toBe(true);
    expect(existsSync(compiledSimulationMigration)).toBe(true);

    const scriptFor = (compiledStore: string, databasePath: string) => `
      const { SqliteWorkflowStore } = require(${JSON.stringify(compiledStore)});
      const { DatabaseSync } = require("node:sqlite");
      const store = new SqliteWorkflowStore(${JSON.stringify(databasePath)});
      store.close();
      const database = new DatabaseSync(${JSON.stringify(databasePath)});
      const row = database.prepare(
        "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
      ).get();
      database.close();
      if (!row || row.schema_version !== 7) throw new Error("schema was not initialized");
    `;
    const projectDatabase = join(temporaryDirectory, "compiled-project.db");
    execFileSync(process.execPath, [
      "-e",
      scriptFor(
        resolve(compiledOrchestration, "persistence", "sqlite-store.js"),
        projectDatabase,
      ),
    ], {
      cwd: projectRoot,
      env: {
        ...process.env,
        NODE_PATH: resolve(projectRoot, "node_modules"),
      },
    });

    const isolatedRuntime = join(temporaryDirectory, "isolated-runtime");
    const copiedOrchestration = join(isolatedRuntime, "orchestration");
    cpSync(compiledOrchestration, copiedOrchestration, { recursive: true });
    const compiledStore = join(
      copiedOrchestration,
      "persistence",
      "sqlite-store.js",
    );
    const isolatedDatabase = join(isolatedRuntime, "fresh.db");

    execFileSync(process.execPath, [
      "-e",
      scriptFor(compiledStore, isolatedDatabase),
    ], {
      cwd: isolatedRuntime,
      env: {
        ...process.env,
        NODE_PATH: resolve(projectRoot, "node_modules"),
      },
    });

    const legacyDatabase = join(isolatedRuntime, "legacy-v1.db");
    const legacyStore = new SqliteWorkflowStore(legacyDatabase);
    legacyStore.close();
    downgradeToVersion1(legacyDatabase);
    execFileSync(process.execPath, [
      "-e",
      scriptFor(compiledStore, legacyDatabase),
    ], {
      cwd: isolatedRuntime,
      env: {
        ...process.env,
        NODE_PATH: resolve(projectRoot, "node_modules"),
      },
    });

    const legacyV6Database = join(isolatedRuntime, "legacy-v6.db");
    const legacyV6Store = new SqliteWorkflowStore(legacyV6Database);
    legacyV6Store.close();
    downgradeToVersion6(legacyV6Database);
    execFileSync(process.execPath, [
      "-e",
      scriptFor(compiledStore, legacyV6Database),
    ], {
      cwd: isolatedRuntime,
      env: {
        ...process.env,
        NODE_PATH: resolve(projectRoot, "node_modules"),
      },
    });
  });

  it("creates and reads a run at revision 1", () => {
    const created = store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });

    expect(created.revision).toBe(1);
    const loaded = store.getWorkflowState("run-1");
    expect(loaded.state).toEqual(makeState());
    expect(loaded.definition).toEqual(definition);
    expect(loaded.latestCheckpoint).toBeNull();
  });

  it("updates workflow state and increments revision exactly once", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    const state = makeState("run-1", "running");

    const updated = store.updateWorkflowState({
      workflowRunId: "run-1",
      expectedRevision: 1,
      state,
    });
    expect(updated.revision).toBe(2);
    expect(store.getWorkflowState("run-1").revision).toBe(2);
  });

  it("rejects stale state revisions without changing persisted state", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    store.updateWorkflowState({
      workflowRunId: "run-1",
      expectedRevision: 1,
      state: makeState("run-1", "running"),
    });

    expect(() => store.updateWorkflowState({
      workflowRunId: "run-1",
      expectedRevision: 1,
      state: makeState("run-1", "failed"),
    })).toThrow(WorkflowRevisionConflictError);
    expect(store.getWorkflowState("run-1").revision).toBe(2);
    expect(store.getWorkflowState("run-1").state.status).toBe("running");
  });

  it("inserts and retrieves lifecycle events in sequence order without revision changes", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 1,
      events: [makeEvent(1), makeEvent(2)],
    });

    expect(store.getLifecycleEvents("run-1", 1).map((event) => event.sequence)).toEqual([2]);
    expect(store.getWorkflowState("run-1").revision).toBe(1);
  });

  it("rejects an event JSON sequence that differs from its SQL sequence", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 1,
      events: [makeEvent(1)],
    });

    const database = new DatabaseSync(databasePath);
    const row = database.prepare(
      "SELECT event_json FROM workflow_events WHERE workflow_run_id = ? AND sequence = ?",
    ).get("run-1", 1);
    const event = JSON.parse(String(row?.event_json)) as Record<string, unknown>;
    event.sequence = 99;
    database.prepare(
      "UPDATE workflow_events SET event_json = ? WHERE workflow_run_id = ? AND sequence = ?",
    ).run(JSON.stringify(event), "run-1", 1);
    database.close();

    expect(() => store.getLifecycleEvents("run-1", 0))
      .toThrow(CorruptWorkflowStoreDataError);
  });

  it("rejects an event JSON ID that differs from its SQL ID", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 1,
      events: [makeEvent(1)],
    });

    const database = new DatabaseSync(databasePath);
    const row = database.prepare(
      "SELECT event_json FROM workflow_events WHERE workflow_run_id = ? AND sequence = ?",
    ).get("run-1", 1);
    const event = JSON.parse(String(row?.event_json)) as Record<string, unknown>;
    event.eventId = "tampered-event-id";
    database.prepare(
      "UPDATE workflow_events SET event_json = ? WHERE workflow_run_id = ? AND sequence = ?",
    ).run(JSON.stringify(event), "run-1", 1);
    database.close();

    expect(() => store.getLifecycleEvents("run-1", 0))
      .toThrow(CorruptWorkflowStoreDataError);
  });

  it("rejects event sequence gaps, duplicates and run mismatches", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 1,
      events: [makeEvent(1, "event-1")],
    });

    expect(() => store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 2,
      events: [makeEvent(3, "event-3")],
    })).toThrow(InvalidEventSequenceError);
    expect(() => store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 2,
      events: [makeEvent(1, "event-duplicate-sequence")],
    })).toThrow(DuplicateLifecycleEventError);
    expect(() => store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 2,
      events: [makeEvent(2, "event-1")],
    })).toThrow(DuplicateEventError);
    expect(() => store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 2,
      events: [makeEvent(2, "event-wrong-run", "run-2")],
    })).toThrow(WorkflowRunMismatchError);
  });

  it("saves checkpoints at the current revision without incrementing it", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    const checkpoint = makeCheckpoint(makeState(), 1);

    expect(store.saveCheckpoint({
      checkpoint,
      expectedRevision: 1,
    })).toEqual(checkpoint);
    expect(store.getLatestCheckpoint("run-1")).toEqual(checkpoint);
    expect(store.getWorkflowState("run-1").revision).toBe(1);
  });

  it("rejects a checkpoint JSON version that differs from its SQL version", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    const checkpoint = makeCheckpoint(makeState(), 1);
    store.saveCheckpoint({ checkpoint, expectedRevision: 1 });

    const database = new DatabaseSync(databasePath);
    const row = database.prepare(
      "SELECT checkpoint_json FROM workflow_checkpoints WHERE workflow_run_id = ? AND version = ?",
    ).get("run-1", 1);
    const corrupted = JSON.parse(String(row?.checkpoint_json)) as Record<string, unknown>;
    corrupted.version = 2;
    database.prepare(
      "UPDATE workflow_checkpoints SET checkpoint_json = ? WHERE workflow_run_id = ? AND version = ?",
    ).run(JSON.stringify(corrupted), "run-1", 1);
    database.close();

    expect(() => store.getLatestCheckpoint("run-1"))
      .toThrow(CorruptWorkflowStoreDataError);
  });

  it("rejects checkpoint JSON IDs or state revisions that differ from their SQL columns", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    const state = makeState("run-1", "running");
    store.updateWorkflowState({
      workflowRunId: "run-1",
      expectedRevision: 1,
      state,
    });
    const checkpoint = makeCheckpoint(state, 2);
    store.saveCheckpoint({ checkpoint, expectedRevision: 2 });

    const database = new DatabaseSync(databasePath);
    const row = database.prepare(
      "SELECT checkpoint_json FROM workflow_checkpoints WHERE workflow_run_id = ? AND version = ?",
    ).get("run-1", 1);
    const original = JSON.parse(String(row?.checkpoint_json)) as Record<string, unknown>;

    for (const corrupted of [
      { ...original, id: "tampered-checkpoint-id" },
      { ...original, stateRevision: 1 },
    ]) {
      database.prepare(
        "UPDATE workflow_checkpoints SET checkpoint_json = ? WHERE workflow_run_id = ? AND version = ?",
      ).run(JSON.stringify(corrupted), "run-1", 1);
      expect(() => store.getLatestCheckpoint("run-1"))
        .toThrow(CorruptWorkflowStoreDataError);
    }
    database.close();
  });

  it("rejects invalid checkpoint revisions and snapshots", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });

    expect(() => store.saveCheckpoint({
      checkpoint: makeCheckpoint(makeState(), 2),
      expectedRevision: 1,
    })).toThrow(CheckpointRevisionMismatchError);
    expect(() => store.saveCheckpoint({
      checkpoint: makeCheckpoint(makeState("run-1", "running"), 1),
      expectedRevision: 1,
    })).toThrow(TransactionValidationError);
    expect(store.getLatestCheckpoint("run-1")).toBeNull();
  });

  it("commits state, events and checkpoint together", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    const runningState = makeState("run-1", "running");
    const checkpoint = makeCheckpoint(runningState, 2);

    const result = store.executeTransaction({
      workflowRunId: "run-1",
      expectedRevision: 1,
      expectedNextSequence: 1,
      state: runningState,
      events: [makeEvent(1)],
      checkpoint,
    });

    expect(result.state.revision).toBe(2);
    expect(store.getWorkflowState("run-1").state.status).toBe("running");
    expect(store.getLifecycleEvents("run-1", 0)).toHaveLength(1);
    expect(store.getLatestCheckpoint("run-1")?.stateRevision).toBe(2);
  });

  it("rolls back all transaction writes after a forced SQLite error", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    const triggerConnection = new DatabaseSync(databasePath);
    triggerConnection.exec(`
      CREATE TRIGGER reject_test_event
      BEFORE INSERT ON workflow_events
      WHEN NEW.sequence = 1
      BEGIN
        SELECT RAISE(ABORT, 'forced integration failure');
      END
    `);

    try {
      expect(() => store.executeTransaction({
        workflowRunId: "run-1",
        expectedRevision: 1,
        expectedNextSequence: 1,
        state: makeState("run-1", "running"),
        events: [makeEvent(1)],
      })).toThrow();
    } finally {
      triggerConnection.close();
    }

    expect(store.getWorkflowState("run-1").revision).toBe(1);
    expect(store.getWorkflowState("run-1").state.status).toBe("pending");
    expect(store.getLifecycleEvents("run-1", 0)).toEqual([]);
  });

  it("enforces foreign keys at the SQLite boundary", () => {
    const database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
    });
    expect(() => database.prepare(`
      INSERT INTO workflow_events (
        workflow_run_id, sequence, event_id, event_type, timestamp, event_json
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      "missing-run",
      1,
      "event-1",
      "workflow.started",
      "2026-12-21T10:00:00Z",
      "{}",
    )).toThrow();
    database.close();
  });

  it("enforces execution workflow and composite parent foreign keys", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState("run-1"),
    });
    store.createWorkflowRun({
      workflowRunId: "run-2",
      definition,
      state: makeState("run-2"),
    });
    const database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
    });

    insertRawExecution(database, rawExecutionRow("parent", {
      status: "failed",
    }));
    expect(() => insertRawExecution(
      database,
      rawExecutionRow("child", {
        stepId: "child-step",
        parentExecutionId: "parent",
      }),
    )).not.toThrow();
    expect(() => insertRawExecution(
      database,
      rawExecutionRow("valid-retry", {
        parentExecutionId: "parent",
        attempt: 2,
        isRetry: 1,
      }),
    )).not.toThrow();
    expect(() => insertRawExecution(
      database,
      rawExecutionRow("cross-workflow-child", {
        workflowRunId: "run-2",
        parentExecutionId: "parent",
      }),
    )).toThrow();
    expect(() => insertRawExecution(
      database,
      rawExecutionRow("missing-parent-child", {
        stepId: "missing-parent-step",
        parentExecutionId: "missing-parent",
      }),
    )).toThrow();
    expect(() => insertRawExecution(
      database,
      rawExecutionRow("self-parent", {
        stepId: "self-parent-step",
        parentExecutionId: "self-parent",
      }),
    )).toThrow();
    expect(() => insertRawExecution(
      database,
      rawExecutionRow("duplicate-attempt"),
    )).toThrow();
    expect(() => insertRawExecution(
      database,
      rawExecutionRow("missing-workflow", {
        workflowRunId: "not-a-run",
      }),
    )).toThrow();
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    database.close();
  });

  it("supports cancellation timestamps for pending and running records", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState("run-1"),
    });
    const database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
    });

    expect(() => insertRawExecution(
      database,
      rawExecutionRow("cancelled-pending", {
        stepId: "cancel-pending",
        status: "cancelled",
        completedAt: "2026-12-21T10:00:01.000Z",
      }),
    )).not.toThrow();
    expect(() => insertRawExecution(
      database,
      rawExecutionRow("cancelled-running", {
        stepId: "cancel-running",
        status: "cancelled",
        startedAt: "2026-12-21T10:00:00.000Z",
        completedAt: "2026-12-21T10:00:01.000Z",
      }),
    )).not.toThrow();
    database.close();
  });

  it("enforces retry attempts and parent presence at the SQLite boundary", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState("run-1"),
    });
    const database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
    });
    insertRawExecution(database, rawExecutionRow("retry-parent", {
      status: "failed",
    }));

    expect(() => insertRawExecution(
      database,
      rawExecutionRow("non-retry-attempt-two", {
        stepId: "non-retry-attempt-two",
        attempt: 2,
      }),
    )).toThrow();
    expect(() => insertRawExecution(
      database,
      rawExecutionRow("retry-attempt-one", {
        stepId: "retry-attempt-one",
        parentExecutionId: "retry-parent",
        isRetry: 1,
      }),
    )).toThrow();
    expect(() => insertRawExecution(
      database,
      rawExecutionRow("retry-without-parent", {
        stepId: "retry-without-parent",
        attempt: 2,
        isRetry: 1,
      }),
    )).toThrow();
    expect(() => insertRawExecution(
      database,
      rawExecutionRow("valid-retry", {
        parentExecutionId: "retry-parent",
        attempt: 2,
        isRetry: 1,
      }),
    )).not.toThrow();
    database.close();
  });

  it("persists execution lineage in workflow state JSON", () => {
    const state = WorkflowStateSchema.parse({
      ...makeState(),
      stepStates: [{
        stepId: "analyze",
        status: "failed",
        startedAt: "2026-12-21T10:00:00Z",
        completedAt: "2026-12-21T10:00:01Z",
        executionId: "exec-2",
        attemptCount: 2,
        errorSummary: "failed attempt",
        executionHistory: [
          {
            executionId: "exec-1",
            attempt: 1,
            startedAt: "2026-12-21T09:59:00Z",
            completedAt: "2026-12-21T09:59:30Z",
            outcome: "failed",
          },
          {
            executionId: "exec-2",
            attempt: 2,
            startedAt: "2026-12-21T10:00:00Z",
            completedAt: "2026-12-21T10:00:01Z",
            outcome: "failed",
            parentExecutionId: "exec-1",
          },
        ],
      }],
    });

    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state,
    });
    expect(store.getWorkflowState("run-1").state.stepStates[0].executionHistory)
      .toEqual(state.stepStates[0].executionHistory);
  });

  it("persists across close and reopen and rejects operations after close", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    store.close();

    expect(() => store.getWorkflowState("run-1"))
      .toThrow(SqliteWorkflowStoreClosedError);

    store = new SqliteWorkflowStore(databasePath);
    expect(store.getWorkflowState("run-1").revision).toBe(1);
    expect(store.getWorkflowState("run-1").state.workflowRunId).toBe("run-1");
  });

  it("lists only running, failed and approval-pending runs as recoverable", () => {
    for (const [runId, status] of [
      ["run-pending", "pending"],
      ["run-running", "running"],
      ["run-failed", "failed"],
      ["run-approval", "awaiting_approval"],
      ["run-completed", "completed"],
      ["run-cancelled", "cancelled"],
    ] as const) {
      store.createWorkflowRun({
        workflowRunId: runId,
        definition,
        state: makeState(runId, status),
      });
    }

    expect(store.listRecoverableWorkflows().map((record) => record.state.workflowRunId).sort())
      .toEqual(["run-approval", "run-failed", "run-running"]);
  });

  it("rejects persisted JSON and schema corruption on reads", () => {
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    const database = new DatabaseSync(databasePath);
    database.prepare(`
      UPDATE workflow_runs SET state_json = ? WHERE workflow_run_id = ?
    `).run("{broken-json", "run-1");
    database.close();
    expect(() => store.getWorkflowState("run-1"))
      .toThrow(CorruptWorkflowStoreDataError);

    const repair = new DatabaseSync(databasePath);
    repair.prepare(`
      UPDATE workflow_runs SET state_json = ? WHERE workflow_run_id = ?
    `).run(JSON.stringify({ workflowRunId: "run-1", unexpected: true }), "run-1");
    repair.close();
    expect(() => store.getWorkflowState("run-1"))
      .toThrow(CorruptWorkflowStoreDataError);
  });
});
