import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AgentExecutionSchema,
  type AgentExecution,
} from "../execution/execution-contracts";
import {
  CheckpointSchema,
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
} from "../contracts/workflow";
import { LifecycleEventSchema, type WorkflowEvent } from "../contracts/events";
import {
  InvalidPersistenceInputError,
  WorkflowRunMismatchError,
  type AppendLifecycleEventsInput,
  type CreateWorkflowRunInput,
  type PersistedWorkflowState,
  type SaveCheckpointInput,
  type UpdateWorkflowStateInput,
  type WorkflowRunRecord,
  type WorkflowStore,
  type WorkflowStoreTransaction,
  type WorkflowStoreTransactionResult,
} from "./workflow-store";
import { SqliteWorkflowStore } from "./sqlite-store";
import {
  InvalidExecutionRecordError,
  type ExecutionStore,
  type StoredExecution,
  type UpdateExecutionInput,
} from "./execution-store";
import { SqliteExecutionStore } from "./sqlite-execution-store";
import { SqliteApprovalStore } from "./sqlite-approval-store";

const SQLITE_BUSY_TIMEOUT_MS = 5_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Base class for coordinator-level transaction-boundary failures. */
export class OrchestrationCoordinatorError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "OrchestrationCoordinatorError";
    this.code = code;
  }
}

export class OrchestrationCoordinatorClosedError extends OrchestrationCoordinatorError {
  constructor() {
    super(
      "ORCHESTRATION_COORDINATOR_CLOSED",
      "The orchestration transaction coordinator is closed",
    );
    this.name = "OrchestrationCoordinatorClosedError";
  }
}

export class NestedOrchestrationTransactionError extends OrchestrationCoordinatorError {
  constructor() {
    super(
      "NESTED_ORCHESTRATION_TRANSACTION",
      "A coordinator transaction is already in progress; nested calls to runInTransaction are not supported",
    );
    this.name = "NestedOrchestrationTransactionError";
  }
}

export class AsynchronousOrchestrationCallbackError extends OrchestrationCoordinatorError {
  constructor() {
    super(
      "ASYNCHRONOUS_ORCHESTRATION_CALLBACK",
      "runInTransaction callbacks must be synchronous; the callback returned a Promise",
    );
    this.name = "AsynchronousOrchestrationCallbackError";
  }
}

export class OrchestrationTransactionBeginError extends OrchestrationCoordinatorError {
  readonly cause: unknown;

  constructor(cause: unknown) {
    super(
      "ORCHESTRATION_TRANSACTION_BEGIN_FAILED",
      `Could not start the coordinator transaction: ${errorMessage(cause)}`,
    );
    this.name = "OrchestrationTransactionBeginError";
    this.cause = cause;
  }
}

export class OrchestrationTransactionCommitError extends OrchestrationCoordinatorError {
  readonly cause: unknown;

  constructor(cause: unknown) {
    super(
      "ORCHESTRATION_TRANSACTION_COMMIT_FAILED",
      `Could not commit the coordinator transaction: ${errorMessage(cause)}`,
    );
    this.name = "OrchestrationTransactionCommitError";
    this.cause = cause;
  }
}

export class OrchestrationTransactionRollbackFailureError extends OrchestrationCoordinatorError {
  readonly operationError: unknown;
  readonly rollbackError: unknown;

  constructor(operationError: unknown, rollbackError: unknown) {
    super(
      "ORCHESTRATION_TRANSACTION_ROLLBACK_FAILED",
      `Coordinator transaction failed and rollback also failed: ${errorMessage(rollbackError)}`,
    );
    this.name = "OrchestrationTransactionRollbackFailureError";
    this.operationError = operationError;
    this.rollbackError = rollbackError;
  }
}

export class OrchestrationCoordinatorInitializationError extends OrchestrationCoordinatorError {
  constructor(message: string) {
    super("ORCHESTRATION_COORDINATOR_INITIALIZATION_FAILED", message);
    this.name = "OrchestrationCoordinatorInitializationError";
  }
}

export class OrchestrationCoordinatorInitializationCleanupError extends OrchestrationCoordinatorError {
  readonly initializationError: unknown;
  readonly closeError: unknown;

  constructor(initializationError: unknown, closeError: unknown) {
    super(
      "ORCHESTRATION_COORDINATOR_INITIALIZATION_CLEANUP_FAILED",
      `Coordinator initialization failed and the connection could not be closed: ${errorMessage(closeError)}`,
    );
    this.name = "OrchestrationCoordinatorInitializationCleanupError";
    this.initializationError = initializationError;
    this.closeError = closeError;
  }
}

/**
 * Restricted persistence surface handed to a runInTransaction callback.
 * These are the same WorkflowStore/ExecutionStore interfaces every other
 * caller already uses — no raw SQL and no DatabaseSync is ever exposed.
 * Writes are routed through the already-open coordinator transaction via
 * each store's `*InTransaction` methods (Step 3D.3); reads use the stores'
 * ordinary read methods, which never open their own transaction and are
 * therefore safe to call while the coordinator's transaction is open.
 */
export interface OrchestrationTransactionContext {
  readonly workflow: WorkflowStore;
  readonly execution: ExecutionStore;
  readonly retryOverrides: Pick<SqliteApprovalStore, "consumeRetryOverride">;
}

function parseAgentExecution(value: unknown): AgentExecution {
  const result = AgentExecutionSchema.safeParse(value);
  if (!result.success) {
    throw new InvalidExecutionRecordError(
      `Invalid execution record: ${result.error.issues
        .map((issue) => issue.message)
        .join("; ")}`,
      result.error.issues,
    );
  }
  return result.data;
}

/**
 * Adapts SqliteWorkflowStore to the WorkflowStore interface for use inside
 * an already-open coordinator transaction: writes call the transaction-
 * scoped `*InTransaction` methods (never BEGIN/COMMIT/ROLLBACK on their
 * own); reads delegate directly to the store's existing read methods.
 */
class TransactionScopedWorkflowStore implements WorkflowStore {
  constructor(private readonly store: SqliteWorkflowStore) {}

  createWorkflowRun(input: CreateWorkflowRunInput): WorkflowRunRecord {
    const definition = WorkflowDefinitionSchema.parse(input.definition);
    const state = WorkflowStateSchema.parse(input.state);
    if (state.workflowRunId !== input.workflowRunId) {
      throw new WorkflowRunMismatchError(input.workflowRunId, state.workflowRunId);
    }
    if (state.workflowId !== definition.id) {
      throw new InvalidPersistenceInputError(
        "Workflow state workflowId must match workflow definition id",
      );
    }
    return this.store.createWorkflowRunInTransaction(input, definition, state);
  }

  getWorkflowState(workflowRunId: string): WorkflowRunRecord {
    return this.store.getWorkflowState(workflowRunId);
  }

  updateWorkflowState(input: UpdateWorkflowStateInput): PersistedWorkflowState {
    const state = WorkflowStateSchema.parse(input.state);
    if (state.workflowRunId !== input.workflowRunId) {
      throw new WorkflowRunMismatchError(input.workflowRunId, state.workflowRunId);
    }
    return this.store.updateWorkflowStateInTransaction(input, state);
  }

  appendLifecycleEvents(input: AppendLifecycleEventsInput): readonly WorkflowEvent[] {
    const events = input.events.map((event) => LifecycleEventSchema.parse(event));
    return this.store.appendLifecycleEventsInTransaction(input, events);
  }

  getLifecycleEvents(
    workflowRunId: string,
    afterSequence: number,
  ): readonly WorkflowEvent[] {
    return this.store.getLifecycleEvents(workflowRunId, afterSequence);
  }

  saveCheckpoint(input: SaveCheckpointInput) {
    const checkpoint = CheckpointSchema.parse(input.checkpoint);
    return this.store.saveCheckpointInTransaction(input, checkpoint);
  }

  getLatestCheckpoint(workflowRunId: string) {
    return this.store.getLatestCheckpoint(workflowRunId);
  }

  listRecoverableWorkflows(): readonly WorkflowRunRecord[] {
    return this.store.listRecoverableWorkflows();
  }

  executeTransaction(
    transaction: WorkflowStoreTransaction,
  ): WorkflowStoreTransactionResult {
    const state = WorkflowStateSchema.parse(transaction.state);
    const events = transaction.events.map((event) => LifecycleEventSchema.parse(event));
    const checkpoint = transaction.checkpoint
      ? CheckpointSchema.parse(transaction.checkpoint)
      : undefined;
    const normalized: WorkflowStoreTransaction = {
      ...transaction,
      state,
      events,
      checkpoint,
    };
    return this.store.executeTransactionInTransaction(normalized);
  }
}

/**
 * Adapts SqliteExecutionStore to the ExecutionStore interface for use
 * inside an already-open coordinator transaction, mirroring
 * TransactionScopedWorkflowStore.
 */
class TransactionScopedExecutionStore implements ExecutionStore {
  constructor(private readonly store: SqliteExecutionStore) {}

  createExecution(execution: AgentExecution): StoredExecution {
    const record = parseAgentExecution(execution);
    if (record.status !== "pending") {
      throw new InvalidExecutionRecordError(
        "New executions must be created with pending status",
      );
    }
    return this.store.createExecutionInTransaction(record);
  }

  getExecution(executionId: string): StoredExecution {
    return this.store.getExecution(executionId);
  }

  listExecutionsByWorkflow(workflowRunId: string): readonly StoredExecution[] {
    return this.store.listExecutionsByWorkflow(workflowRunId);
  }

  listExecutionsByAgent(agentId: string): readonly StoredExecution[] {
    return this.store.listExecutionsByAgent(agentId);
  }

  updateExecution(input: UpdateExecutionInput): StoredExecution {
    const updated = parseAgentExecution(input.execution);
    if (updated.executionId !== input.executionId) {
      throw new InvalidExecutionRecordError(
        "Updated execution ID must match the requested execution ID",
      );
    }
    return this.store.updateExecutionInTransaction(input, updated);
  }

  listRecoverableExecutions(): readonly StoredExecution[] {
    return this.store.listRecoverableExecutions();
  }
}

/**
 * Owns exactly one SQLite connection and provides a single transaction
 * boundary spanning workflow and execution persistence.
 *
 * Connection ownership and initialization:
 * - Constructed with a file path: the coordinator OWNS the connection.
 *   Schema creation/migration is never reimplemented here — it delegates
 *   entirely to the existing, already-tested SqliteWorkflowStore file-path
 *   constructor, which is opened and immediately closed purely to
 *   guarantee the database file is created or migrated to the current schema
 *   (this bootstrap connection is never used for any transaction). The
 *   coordinator then opens its own single DatabaseSync against that same
 *   now-verified-v3 file, sets the standard durability pragmas
 *   (foreign_keys, WAL, synchronous=FULL — the same ones both stores set
 *   for their own owned connections), and constructs SqliteWorkflowStore
 *   and SqliteExecutionStore against that one connection using their
 *   injected-connection constructors. This is one real connection, not two
 *   independent ones pretending to be shared.
 * - Constructed with an already-open DatabaseSync: the caller OWNS the
 *   connection. The coordinator never initializes, migrates, or rewrites
 *   it — exactly like SqliteWorkflowStore/SqliteExecutionStore already
 *   require, the connection must already be at the current schema version or
 *   construction fails with the stores' own typed schema-compatibility
 *   errors (preserved, not wrapped). close() never closes a caller-owned
 *   connection.
 *
 * Transactions: runInTransaction(callback) opens exactly one
 * BEGIN IMMEDIATE, invokes the synchronous callback with a restricted
 * context exposing only WorkflowStore/ExecutionStore operations (writes
 * routed through the stores' transaction-scoped `*InTransaction` methods;
 * no raw SQL or DatabaseSync access), commits once on success, and rolls
 * back the entire transaction on any failure — including a failing commit.
 * Nested calls to runInTransaction on the same coordinator are rejected
 * without ever issuing a second BEGIN. The callback must be synchronous;
 * a Promise-returning callback is detected and rejected (with rollback)
 * rather than allowing the transaction to remain open across async work.
 */
export class OrchestrationTransactionCoordinator {
  private readonly database: DatabaseSync;
  private readonly ownsConnection: boolean;
  private readonly workflowStore: SqliteWorkflowStore;
  private readonly executionStore: SqliteExecutionStore;
  private readonly context: OrchestrationTransactionContext;
  private closed = false;
  private inTransaction = false;

  constructor(target: string | DatabaseSync) {
    if (typeof target === "string") {
      const bootstrap = new SqliteWorkflowStore(target);
      try {
        bootstrap.close();
      } catch (closeError) {
        throw new OrchestrationCoordinatorInitializationError(
          `Could not close the schema-bootstrap connection: ${errorMessage(closeError)}`,
        );
      }

      const database = new DatabaseSync(resolve(target), {
        enableForeignKeyConstraints: true,
        timeout: SQLITE_BUSY_TIMEOUT_MS,
      });

      try {
        database.exec("PRAGMA foreign_keys = ON");
        const foreignKeys = database.prepare("PRAGMA foreign_keys").get();
        if (!foreignKeys || foreignKeys.foreign_keys !== 1) {
          throw new OrchestrationCoordinatorInitializationError(
            "SQLite foreign-key constraints could not be enabled",
          );
        }

        database.exec("PRAGMA journal_mode = WAL");
        const journalMode = database.prepare("PRAGMA journal_mode").get();
        if (!journalMode || journalMode.journal_mode !== "wal") {
          throw new OrchestrationCoordinatorInitializationError(
            "SQLite WAL journal mode could not be enabled",
          );
        }

        database.exec("PRAGMA synchronous = FULL");
        const synchronous = database.prepare("PRAGMA synchronous").get();
        if (!synchronous || synchronous.synchronous !== 2) {
          throw new OrchestrationCoordinatorInitializationError(
            "SQLite synchronous FULL durability could not be enabled",
          );
        }

        this.workflowStore = new SqliteWorkflowStore(database);
        this.executionStore = new SqliteExecutionStore(database);
      } catch (error) {
        try {
          database.close();
        } catch (closeError) {
          throw new OrchestrationCoordinatorInitializationCleanupError(error, closeError);
        }
        throw error;
      }

      this.database = database;
      this.ownsConnection = true;
    } else {
      this.workflowStore = new SqliteWorkflowStore(target);
      this.executionStore = new SqliteExecutionStore(target);
      this.database = target;
      this.ownsConnection = false;
    }

    this.context = {
      workflow: new TransactionScopedWorkflowStore(this.workflowStore),
      execution: new TransactionScopedExecutionStore(this.executionStore),
      retryOverrides: new SqliteApprovalStore(this.database),
    };
  }

  /**
   * Runs `callback` inside exactly one SQLite transaction spanning both
   * stores. Commits once if `callback` returns normally; rolls back the
   * whole transaction if `callback` throws, returns a Promise, or if COMMIT
   * itself fails. Never issues a nested BEGIN.
   */
  runInTransaction<T>(callback: (context: OrchestrationTransactionContext) => T): T {
    this.assertOpen();
    if (this.inTransaction) {
      throw new NestedOrchestrationTransactionError();
    }

    this.inTransaction = true;
    try {
      try {
        this.database.exec("BEGIN IMMEDIATE");
      } catch (beginError) {
        throw new OrchestrationTransactionBeginError(beginError);
      }

      let result: T;
      try {
        result = callback(this.context);
      } catch (operationError) {
        this.rollbackAfter(operationError);
        throw operationError;
      }

      if (result instanceof Promise) {
        const asyncError = new AsynchronousOrchestrationCallbackError();
        this.rollbackAfter(asyncError);
        throw asyncError;
      }

      try {
        this.database.exec("COMMIT");
      } catch (commitError) {
        this.rollbackAfter(commitError);
        throw new OrchestrationTransactionCommitError(commitError);
      }

      return result;
    } finally {
      this.inTransaction = false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.workflowStore.close();
    this.executionStore.close();
    if (this.ownsConnection) {
      this.database.close();
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new OrchestrationCoordinatorClosedError();
  }

  /** Read-only access to the owned DatabaseSync for dedicated SQLite boundaries
   * such as approval persistence. Callers must not begin/commit transactions
   * while a coordinator transaction is active. */
  rawDatabase(): DatabaseSync {
    this.assertOpen();
    return this.database;
  }

  private rollbackAfter(operationError: unknown): void {
    try {
      this.database.exec("ROLLBACK");
    } catch (rollbackError) {
      throw new OrchestrationTransactionRollbackFailureError(operationError, rollbackError);
    }
  }
}
