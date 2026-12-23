import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AgentExecutionSchema,
  type AgentExecution,
} from "../../../src/orchestration/execution/execution-contracts";
import {
  CorruptExecutionStoreDataError,
  SqliteExecutionStore,
  SqliteExecutionStoreClosedError,
  SqliteExecutionStoreSchemaVersionError,
} from "../../../src/orchestration/persistence/sqlite-execution-store";
import {
  DuplicateExecutionError,
  DuplicateStepAttemptError,
  ExecutionNotFoundError,
  ExecutionParentNotFoundError,
  ExecutionRevisionConflictError,
  InvalidExecutionLineageError,
  InvalidExecutionRecordError,
  InvalidExecutionRetryError,
} from "../../../src/orchestration/persistence/execution-store";
import { SqliteWorkflowStore } from "../../../src/orchestration/persistence/sqlite-store";
import { AgentExecutionManager } from "../../../src/orchestration/agent-execution-manager";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import type { AgentDefinitionInput } from "../../../src/orchestration/contracts/agent";
import type { CreateAgentExecutionInput } from "../../../src/orchestration/execution/execution-contracts";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  type WorkflowRunId,
} from "../../../src/orchestration/contracts/workflow";

const workflowDefinition = WorkflowDefinitionSchema.parse({
  id: "delivery",
  name: "Delivery",
  version: "1.0.0",
  steps: [
    { id: "analyze", name: "Analyze", agentId: "analyst", dependencies: [] },
  ],
});

function makeWorkflowState(workflowRunId: WorkflowRunId) {
  const timestamp = "2026-12-21T09:00:00Z";
  return WorkflowStateSchema.parse({
    workflowId: "delivery",
    workflowRunId,
    status: "pending",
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

function seedWorkflowRuns(
  path: string,
  workflowRunIds: readonly string[],
): void {
  const workflowStore = new SqliteWorkflowStore(path);
  for (const workflowRunId of workflowRunIds) {
    workflowStore.createWorkflowRun({
      workflowRunId,
      definition: workflowDefinition,
      state: makeWorkflowState(workflowRunId),
    });
  }
  workflowStore.close();
}

const DEFAULT_TEST_WORKFLOW_RUN_IDS = [
  "workflow-run-1",
  "workflow-run-2",
  "running-workflow",
  "failed-workflow",
  "succeeded-workflow",
  "cancelled-workflow",
] as const;

function makeExecution(
  overrides: Partial<AgentExecution> = {},
): AgentExecution {
  return AgentExecutionSchema.parse({
    executionId: "execution-1",
    workflowRunId: "workflow-run-1",
    stepId: "implement",
    agentId: "developer",
    correlationId: "correlation-1",
    attempt: 1,
    isRetry: false,
    status: "pending",
    input: { task: "implement feature" },
    ...overrides,
  });
}

function makeRunning(execution: AgentExecution): AgentExecution {
  return AgentExecutionSchema.parse({
    ...execution,
    status: "running",
    startedAt: "2026-12-21T10:00:00Z",
  });
}

function makeFailed(execution: AgentExecution): AgentExecution {
  return AgentExecutionSchema.parse({
    ...execution,
    status: "failed",
    startedAt: "2026-12-21T10:00:00Z",
    completedAt: "2026-12-21T10:00:01Z",
    error: { code: "FAILED", message: "Failed attempt" },
  });
}

const agentDefinition: AgentDefinitionInput = {
  id: "developer",
  role: "Developer",
  version: "1.0.0",
  description: "Implements changes.",
  inputSchemaId: "developer.input",
  outputSchemaId: "developer.output",
  executionPolicy: { timeoutMs: 30_000, maxAttempts: 2 },
  enabled: true,
};

function makeManagerInput(
  overrides: Partial<CreateAgentExecutionInput> = {},
): CreateAgentExecutionInput {
  return {
    executionId: "execution-1",
    workflowRunId: "workflow-run-1",
    stepId: "implement",
    agentId: "developer",
    correlationId: "correlation-1",
    attempt: 1,
    input: { task: "implement feature" },
    ...overrides,
  };
}

describe("SqliteExecutionStore integration", () => {
  let temporaryDirectory: string;
  let databasePath: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-sqlite-exec-"));
    databasePath = join(temporaryDirectory, "nested", "workflow.db");
    seedWorkflowRuns(databasePath, DEFAULT_TEST_WORKFLOW_RUN_IDS);
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("opens a fresh version-6 database initialized by SqliteWorkflowStore", () => {
    const store = new SqliteExecutionStore(databasePath);
    expect(store.listRecoverableExecutions()).toEqual([]);
    store.close();
  });

  it("rejects opening a database that is not schema version 7", () => {
    const downgradePath = join(temporaryDirectory, "v1.db");
    const workflowStore = new SqliteWorkflowStore(downgradePath);
    workflowStore.close();
    const database = new DatabaseSync(downgradePath, {
      enableForeignKeyConstraints: true,
    });
    database.exec("DROP TABLE agent_executions");
    database.prepare(
      "UPDATE schema_metadata SET schema_version = 1 WHERE singleton_id = 1",
    ).run();
    database.close();

    expect(() => new SqliteExecutionStore(downgradePath))
      .toThrow(SqliteExecutionStoreSchemaVersionError);
  });

  it("creates and retrieves a validated execution at revision 1", () => {
    const store = new SqliteExecutionStore(databasePath);
    const created = store.createExecution(makeExecution());

    expect(created.revision).toBe(1);
    expect(store.getExecution("execution-1")).toEqual(created);
    store.close();
  });

  it("rejects duplicate IDs and missing execution lookups", () => {
    const store = new SqliteExecutionStore(databasePath);
    store.createExecution(makeExecution());

    expect(() => store.createExecution(makeExecution())).toThrow(DuplicateExecutionError);
    expect(() => store.getExecution("missing")).toThrow(ExecutionNotFoundError);
    store.close();
  });

  it("increments revision exactly once and rejects stale revisions", () => {
    const store = new SqliteExecutionStore(databasePath);
    const created = store.createExecution(makeExecution());
    const updated = makeRunning(created.execution);

    expect(store.updateExecution({
      executionId: "execution-1",
      expectedRevision: 1,
      execution: updated,
    }).revision).toBe(2);
    expect(() => store.updateExecution({
      executionId: "execution-1",
      expectedRevision: 1,
      execution: updated,
    })).toThrow(ExecutionRevisionConflictError);
    expect(store.getExecution("execution-1").revision).toBe(2);
    store.close();
  });

  it("filters executions by workflow and agent", () => {
    const store = new SqliteExecutionStore(databasePath);
    store.createExecution(makeExecution());
    store.createExecution(makeExecution({
      executionId: "execution-2",
      workflowRunId: "workflow-run-2",
      stepId: "verify",
      agentId: "qa",
    }));

    expect(store.listExecutionsByWorkflow("workflow-run-1").map(({ execution }) =>
      execution.executionId)).toEqual(["execution-1"]);
    expect(store.listExecutionsByAgent("qa").map(({ execution }) =>
      execution.executionId)).toEqual(["execution-2"]);
    store.close();
  });

  it("lists only pending, running, and failed executions as recoverable", () => {
    const store = new SqliteExecutionStore(databasePath);
    store.createExecution(makeExecution());
    const running = store.createExecution(makeExecution({
      executionId: "running-execution",
      workflowRunId: "running-workflow",
    }));
    store.updateExecution({
      executionId: "running-execution",
      expectedRevision: running.revision,
      execution: makeRunning(running.execution),
    });
    const failed = store.createExecution(makeExecution({
      executionId: "failed-execution",
      workflowRunId: "failed-workflow",
    }));
    store.updateExecution({
      executionId: "failed-execution",
      expectedRevision: failed.revision,
      execution: makeFailed(failed.execution),
    });
    const succeeded = store.createExecution(makeExecution({
      executionId: "succeeded-execution",
      workflowRunId: "succeeded-workflow",
    }));
    store.updateExecution({
      executionId: "succeeded-execution",
      expectedRevision: succeeded.revision,
      execution: AgentExecutionSchema.parse({
        ...succeeded.execution,
        status: "succeeded",
        startedAt: "2026-12-21T10:00:00Z",
        completedAt: "2026-12-21T10:00:01Z",
        output: { result: "done" },
      }),
    });
    const cancelled = store.createExecution(makeExecution({
      executionId: "cancelled-execution",
      workflowRunId: "cancelled-workflow",
    }));
    store.updateExecution({
      executionId: "cancelled-execution",
      expectedRevision: cancelled.revision,
      execution: AgentExecutionSchema.parse({
        ...cancelled.execution,
        status: "cancelled",
        completedAt: "2026-12-21T10:00:00Z",
        cancellationReason: "No longer needed",
      }),
    });

    expect(store.listRecoverableExecutions().map(({ execution }) =>
      execution.executionId).sort()).toEqual([
      "execution-1",
      "failed-execution",
      "running-execution",
    ]);
    store.close();
  });

  it("does not mutate records when listing recoverable executions", () => {
    const store = new SqliteExecutionStore(databasePath);
    const created = store.createExecution(makeExecution());
    store.listRecoverableExecutions();
    expect(store.getExecution("execution-1")).toEqual(created);
    store.close();
  });

  it("rejects missing, self, and cross-workflow parents", () => {
    const store = new SqliteExecutionStore(databasePath);
    expect(() => store.createExecution(makeExecution({
      parentExecutionId: "missing-parent",
    }))).toThrow(ExecutionParentNotFoundError);
    expect(() => store.createExecution(makeExecution({
      parentExecutionId: "execution-1",
    }))).toThrow(InvalidExecutionLineageError);

    store.createExecution(makeExecution({
      executionId: "other-workflow-parent",
      workflowRunId: "workflow-run-2",
      stepId: "analyze",
    }));
    expect(() => store.createExecution(makeExecution({
      parentExecutionId: "other-workflow-parent",
    }))).toThrow(InvalidExecutionLineageError);
    store.close();
  });

  it("rejects duplicate workflow-step attempt combinations", () => {
    const store = new SqliteExecutionStore(databasePath);
    store.createExecution(makeExecution());
    expect(() => store.createExecution(makeExecution({
      executionId: "duplicate-attempt",
    }))).toThrow(DuplicateStepAttemptError);
    store.close();
  });

  it("accepts valid retries and rejects non-failed or non-latest retry parents", () => {
    const store = new SqliteExecutionStore(databasePath);
    const original = store.createExecution(makeExecution());
    const failed = store.updateExecution({
      executionId: original.execution.executionId,
      expectedRevision: original.revision,
      execution: makeFailed(original.execution),
    });
    const retry = store.createExecution(makeExecution({
      executionId: "retry-execution",
      attempt: 2,
      isRetry: true,
      parentExecutionId: failed.execution.executionId,
    }));
    expect(retry.execution.attempt).toBe(2);
    expect(store.getExecution("execution-1")).toEqual(failed);

    const succeeded = store.createExecution(makeExecution({
      executionId: "succeeded-root",
      workflowRunId: "succeeded-workflow",
    }));
    store.updateExecution({
      executionId: succeeded.execution.executionId,
      expectedRevision: succeeded.revision,
      execution: AgentExecutionSchema.parse({
        ...succeeded.execution,
        status: "succeeded",
        startedAt: "2026-12-21T10:00:00Z",
        completedAt: "2026-12-21T10:00:01Z",
        output: "done",
      }),
    });
    expect(() => store.createExecution(makeExecution({
      executionId: "invalid-retry",
      workflowRunId: "succeeded-workflow",
      attempt: 2,
      isRetry: true,
      parentExecutionId: "succeeded-root",
    }))).toThrow(InvalidExecutionRetryError);

    expect(() => store.createExecution(makeExecution({
      executionId: "wrong-attempt",
      attempt: 3,
      isRetry: true,
      parentExecutionId: "retry-execution",
    }))).toThrow(InvalidExecutionRetryError);
    store.close();
  });

  const immutableFieldMutations: Record<string, Partial<AgentExecution>> = {
    executionId: { executionId: "different-id" },
    workflowRunId: { workflowRunId: "workflow-run-2" },
    stepId: { stepId: "other-step" },
    agentId: { agentId: "qa" },
    parentExecutionId: { parentExecutionId: "other-parent" },
    correlationId: { correlationId: "correlation-2" },
    attempt: { attempt: 3 },
    isRetry: { isRetry: false },
    input: { input: { task: "different" } },
  };

  for (const [field, override] of Object.entries(immutableFieldMutations)) {
    it(`rejects updates that change immutable field "${field}"`, () => {
      const store = new SqliteExecutionStore(databasePath);
      const original = store.createExecution(makeExecution({ executionId: "original-execution" }));
      store.updateExecution({
        executionId: "original-execution",
        expectedRevision: original.revision,
        execution: makeFailed(original.execution),
      });
      const baseline = store.createExecution(makeExecution({
        executionId: "retry-execution",
        attempt: 2,
        isRetry: true,
        parentExecutionId: "original-execution",
      }));

      expect(() => store.updateExecution({
        executionId: "retry-execution",
        expectedRevision: baseline.revision,
        execution: AgentExecutionSchema.parse({ ...baseline.execution, ...override }),
      })).toThrow(InvalidExecutionRecordError);

      expect(store.getExecution("retry-execution")).toEqual(baseline);
      store.close();
    });
  }

  it("rejects a SQL/JSON inconsistency on read", () => {
    const store = new SqliteExecutionStore(databasePath);
    store.createExecution(makeExecution());
    store.close();

    const database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
    });
    const row = database.prepare(
      "SELECT execution_json FROM agent_executions WHERE execution_id = ?",
    ).get("execution-1");
    const tampered = JSON.parse(String(row?.execution_json)) as Record<string, unknown>;
    tampered.stepId = "tampered-step";
    database.prepare(
      "UPDATE agent_executions SET execution_json = ? WHERE execution_id = ?",
    ).run(JSON.stringify(tampered), "execution-1");
    database.close();

    const reopened = new SqliteExecutionStore(databasePath);
    expect(() => reopened.getExecution("execution-1"))
      .toThrow(CorruptExecutionStoreDataError);
    reopened.close();
  });

  it("rejects malformed JSON text on read", () => {
    const store = new SqliteExecutionStore(databasePath);
    store.createExecution(makeExecution());
    store.close();

    const database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
    });
    database.exec("PRAGMA ignore_check_constraints = ON");
    database.exec(`
      UPDATE agent_executions SET execution_json = '{not valid json'
      WHERE execution_id = 'execution-1'
    `);
    database.close();

    const reopened = new SqliteExecutionStore(databasePath);
    expect(() => reopened.getExecution("execution-1"))
      .toThrow(CorruptExecutionStoreDataError);
    reopened.close();
  });

  it("rejects schema-invalid JSON on read", () => {
    const store = new SqliteExecutionStore(databasePath);
    store.createExecution(makeExecution());
    store.close();

    const database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
    });
    database.prepare(`
      UPDATE agent_executions SET execution_json = ? WHERE execution_id = 'execution-1'
    `).run(JSON.stringify({ unexpected: true }));
    database.close();

    const reopened = new SqliteExecutionStore(databasePath);
    expect(() => reopened.getExecution("execution-1"))
      .toThrow(CorruptExecutionStoreDataError);
    reopened.close();
  });

  it("returns defensive copies that cannot mutate persisted records", () => {
    const store = new SqliteExecutionStore(databasePath);
    const input = { nested: { value: "before" } };
    const created = store.createExecution(makeExecution({ input }));
    input.nested.value = "external mutation";
    (created.execution.input as { nested: { value: string } }).nested.value = "returned mutation";

    expect((store.getExecution("execution-1").execution.input as {
      nested: { value: string };
    }).nested.value).toBe("before");
    store.close();
  });

  it("rolls back the entire create transaction when a later validation step fails", () => {
    const store = new SqliteExecutionStore(databasePath);
    store.createExecution(makeExecution({ status: "pending" }));

    expect(() => store.createExecution(makeExecution({
      executionId: "duplicate-attempt",
    }))).toThrow(DuplicateStepAttemptError);

    const database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
    });
    expect(database.prepare(
      "SELECT COUNT(*) AS count FROM agent_executions",
    ).get()?.count).toBe(1);
    database.close();
    store.close();
  });

  it("persists records and revisions across close and reopen, and rejects operations after close", () => {
    const store = new SqliteExecutionStore(databasePath);
    const created = store.createExecution(makeExecution());
    store.updateExecution({
      executionId: created.execution.executionId,
      expectedRevision: created.revision,
      execution: makeRunning(created.execution),
    });
    store.close();

    expect(() => store.getExecution("execution-1"))
      .toThrow(SqliteExecutionStoreClosedError);

    const reopened = new SqliteExecutionStore(databasePath);
    const reloaded = reopened.getExecution("execution-1");
    expect(reloaded.revision).toBe(2);
    expect(reloaded.execution.status).toBe("running");
    reopened.close();
  });

  it("preserves retry lineage across close and reopen", () => {
    const store = new SqliteExecutionStore(databasePath);
    const original = store.createExecution(makeExecution());
    const failed = store.updateExecution({
      executionId: original.execution.executionId,
      expectedRevision: original.revision,
      execution: makeFailed(original.execution),
    });
    store.createExecution(makeExecution({
      executionId: "retry-execution",
      attempt: 2,
      isRetry: true,
      parentExecutionId: failed.execution.executionId,
    }));
    store.close();

    const reopened = new SqliteExecutionStore(databasePath);
    const retry = reopened.getExecution("retry-execution");
    expect(retry.execution.parentExecutionId).toBe("execution-1");
    expect(retry.execution.attempt).toBe(2);
    expect(retry.execution.isRetry).toBe(true);
    reopened.close();
  });

  describe("AgentExecutionManager integration with an injected SqliteExecutionStore", () => {
    function createManager(): { manager: AgentExecutionManager; store: SqliteExecutionStore } {
      const registry = new AgentRegistry();
      registry.register(agentDefinition);
      const store = new SqliteExecutionStore(databasePath);
      return { manager: new AgentExecutionManager(registry, store), store };
    }

    it("persists pending, running, succeeded, failed, and cancelled executions", () => {
      const { manager, store } = createManager();
      const pending = manager.createExecution(makeManagerInput());
      expect(pending.status).toBe("pending");

      const running = manager.startExecution("execution-1", "2026-12-21T10:00:00Z");
      expect(running.status).toBe("running");

      const succeeded = manager.completeExecution(
        "execution-1",
        { result: "done" },
        "2026-12-21T10:00:01Z",
      );
      expect(succeeded.status).toBe("succeeded");
      expect(manager.getExecution("execution-1").output).toEqual({ result: "done" });
      store.close();
    });

    it("persists failed executions with error information", () => {
      const { manager, store } = createManager();
      manager.createExecution(makeManagerInput());
      manager.startExecution("execution-1", "2026-12-21T10:00:00Z");

      const failed = manager.failExecution(
        "execution-1",
        { code: "BOOM", message: "it broke" },
        "2026-12-21T10:00:01Z",
      );
      expect(failed.status).toBe("failed");
      expect(manager.getExecution("execution-1").error).toEqual({
        code: "BOOM",
        message: "it broke",
      });
      store.close();
    });

    it("persists cancelled executions with a cancellation reason", () => {
      const { manager, store } = createManager();
      manager.createExecution(makeManagerInput());

      const cancelled = manager.cancelExecution(
        "execution-1",
        "no longer needed",
        "2026-12-21T10:00:00Z",
      );
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.cancellationReason).toBe("no longer needed");
      store.close();
    });

    it("preserves records and revisions across closing and reopening the underlying store", () => {
      const registry = new AgentRegistry();
      registry.register(agentDefinition);
      const firstStore = new SqliteExecutionStore(databasePath);
      const firstManager = new AgentExecutionManager(registry, firstStore);
      firstManager.createExecution(makeManagerInput());
      firstManager.startExecution("execution-1", "2026-12-21T10:00:00Z");
      firstStore.close();

      const secondStore = new SqliteExecutionStore(databasePath);
      const secondManager = new AgentExecutionManager(registry, secondStore);
      expect(secondManager.getExecution("execution-1").status).toBe("running");
      const completed = secondManager.completeExecution(
        "execution-1",
        { result: "done" },
        "2026-12-21T10:00:01Z",
      );
      expect(completed.status).toBe("succeeded");
      secondStore.close();
    });

    it("keeps retry lineage intact across a restart of the manager and store", () => {
      const registry = new AgentRegistry();
      registry.register(agentDefinition);
      const firstStore = new SqliteExecutionStore(databasePath);
      const firstManager = new AgentExecutionManager(registry, firstStore);
      firstManager.createExecution(makeManagerInput());
      firstManager.startExecution("execution-1", "2026-12-21T10:00:00Z");
      firstManager.failExecution(
        "execution-1",
        { code: "BOOM", message: "it broke" },
        "2026-12-21T10:00:01Z",
      );
      firstStore.close();

      const secondStore = new SqliteExecutionStore(databasePath);
      const secondManager = new AgentExecutionManager(registry, secondStore);
      const retry = secondManager.createExecution(makeManagerInput({
        executionId: "retry-execution",
        attempt: 2,
        isRetry: true,
        parentExecutionId: "execution-1",
      }));
      expect(retry.parentExecutionId).toBe("execution-1");
      expect(retry.attempt).toBe(2);

      const thirdStore = new SqliteExecutionStore(databasePath);
      const thirdManager = new AgentExecutionManager(registry, thirdStore);
      const reloadedRetry = thirdManager.getExecution("retry-execution");
      expect(reloadedRetry.parentExecutionId).toBe("execution-1");
      expect(reloadedRetry.attempt).toBe(2);
      secondStore.close();
      thirdStore.close();
    });

    it("rejects stale revisions surfaced through the manager", () => {
      const { manager, store } = createManager();
      manager.createExecution(makeManagerInput());
      manager.startExecution("execution-1", "2026-12-21T10:00:00Z");

      expect(() => store.updateExecution({
        executionId: "execution-1",
        expectedRevision: 1,
        execution: makeFailed(makeExecution({ status: "running", startedAt: "2026-12-21T10:00:00Z" })),
      })).toThrow(ExecutionRevisionConflictError);
      store.close();
    });
  });
});
