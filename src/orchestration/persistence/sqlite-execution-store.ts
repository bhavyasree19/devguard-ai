import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import {
  AgentExecutionSchema,
  type AgentExecution,
} from "../execution/execution-contracts";
import {
  DuplicateExecutionError,
  DuplicateStepAttemptError,
  ExecutionNotFoundError,
  ExecutionParentNotFoundError,
  ExecutionRevisionConflictError,
  ExecutionStoreError,
  ExecutionStoreIntegrityError,
  InvalidExecutionLineageError,
  InvalidExecutionRecordError,
  InvalidExecutionRetryError,
  type ExecutionStore,
  type StoredExecution,
  type UpdateExecutionInput,
} from "./execution-store";
import {
  assertAgentExecutionsTableCompatible,
  assertForeignKeysValid,
  assertNoUserDefinedTriggers,
} from "./sqlite-store";

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const REQUIRED_SCHEMA_VERSION = 7;

export class SqliteExecutionStoreClosedError extends ExecutionStoreError {
  constructor() {
    super("SQLITE_EXECUTION_STORE_CLOSED", "The SQLite execution store is closed");
    this.name = "SqliteExecutionStoreClosedError";
  }
}

export class SqliteExecutionStoreInitializationError extends ExecutionStoreError {
  constructor(message: string) {
    super("SQLITE_EXECUTION_STORE_INITIALIZATION_FAILED", message);
    this.name = "SqliteExecutionStoreInitializationError";
  }
}

export class SqliteExecutionStoreSchemaVersionError extends SqliteExecutionStoreInitializationError {
  constructor(message: string) {
    super(`Incompatible SQLite execution-store schema: ${message}`);
    this.name = "SqliteExecutionStoreSchemaVersionError";
  }
}

export class SqliteExecutionStoreInitializationCleanupError extends ExecutionStoreError {
  readonly initializationError: unknown;
  readonly closeError: unknown;

  constructor(initializationError: unknown, closeError: unknown) {
    super(
      "SQLITE_EXECUTION_STORE_INITIALIZATION_CLEANUP_FAILED",
      `SQLite execution-store initialization failed and the connection could not be closed: ${errorMessage(closeError)}`,
    );
    this.name = "SqliteExecutionStoreInitializationCleanupError";
    this.initializationError = initializationError;
    this.closeError = closeError;
  }
}

export class SqliteExecutionStoreTransactionRequiredError extends ExecutionStoreError {
  constructor(operation: string) {
    super(
      "SQLITE_EXECUTION_STORE_TRANSACTION_REQUIRED",
      `"${operation}" must be called within an already-open transaction`,
    );
    this.name = "SqliteExecutionStoreTransactionRequiredError";
  }
}

export class SqliteExecutionStoreRollbackFailureError extends ExecutionStoreError {
  readonly operationError: unknown;
  readonly rollbackError: unknown;

  constructor(operationError: unknown, rollbackError: unknown) {
    super(
      "SQLITE_EXECUTION_STORE_ROLLBACK_FAILED",
      `SQLite execution-store operation failed and rollback also failed: ${errorMessage(rollbackError)}`,
    );
    this.name = "SqliteExecutionStoreRollbackFailureError";
    this.operationError = operationError;
    this.rollbackError = rollbackError;
  }
}

export class CorruptExecutionStoreDataError extends ExecutionStoreIntegrityError {
  readonly executionId: string;

  constructor(executionId: string, reason: string) {
    super(`Invalid persisted execution "${executionId}": ${reason}`);
    this.name = "CorruptExecutionStoreDataError";
    this.executionId = executionId;
  }
}

type SqlRow = Record<string, unknown>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readString(row: SqlRow, column: string): string {
  const value = row[column];
  if (typeof value !== "string") {
    throw new CorruptExecutionStoreDataError(
      String(row.execution_id ?? "unknown"),
      `Expected text column "${column}"`,
    );
  }
  return value;
}

function readOptionalString(row: SqlRow, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new CorruptExecutionStoreDataError(
      String(row.execution_id ?? "unknown"),
      `Expected text or null column "${column}"`,
    );
  }
  return value;
}

function readInteger(row: SqlRow, column: string): number {
  const value = row[column];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new CorruptExecutionStoreDataError(
      String(row.execution_id ?? "unknown"),
      `Expected safe integer column "${column}"`,
    );
  }
  return value;
}

function serializeExecutionJson(record: AgentExecution): string {
  try {
    const json = JSON.stringify(record);
    if (json === undefined) throw new Error("Value is not JSON serializable");
    return json;
  } catch (error) {
    throw new InvalidExecutionRecordError(
      `Could not serialize execution record: ${errorMessage(error)}`,
    );
  }
}

/**
 * Durable, synchronous ExecutionStore backed by the current-schema
 * `agent_executions` table that SqliteWorkflowStore creates and migrates.
 *
 * Connection ownership:
 * - Constructed with a file path: this store opens and OWNS the connection.
 *   close() closes it. Durability pragmas (WAL, synchronous=FULL) are set
 *   and verified on this connection.
 * - Constructed with an existing `DatabaseSync`: the caller OWNS the
 *   connection. This store never sets durability pragmas on it (those are
 *   the owner's responsibility) and close() only stops this store from
 *   accepting further operations; it does not close the shared connection.
 *
 * This store does not create or migrate schema. It only opens a database
 * that already reports the current schema version (typically initialized via
 * SqliteWorkflowStore). It does not modify SqliteWorkflowStore's connection
 * behavior.
 *
 * Two separate SqliteWorkflowStore/SqliteExecutionStore connections to the
 * same file are independent SQLite connections: they do NOT share a single
 * transaction. Workflow writes and execution writes are therefore not yet
 * atomic across domains; a shared transaction coordinator spanning both
 * stores is a later milestone.
 */
export class SqliteExecutionStore implements ExecutionStore {
  private readonly database: DatabaseSync;
  private readonly ownsConnection: boolean;
  private closed = false;

  constructor(target: string | DatabaseSync) {
    if (typeof target === "string") {
      if (!target.trim() || target === ":memory:") {
        throw new InvalidExecutionRecordError(
          "A non-empty file-backed SQLite database path is required",
        );
      }

      const database = new DatabaseSync(resolve(target), {
        enableForeignKeyConstraints: true,
        timeout: SQLITE_BUSY_TIMEOUT_MS,
      });
      try {
        this.initializeConnection(database, true);
      } catch (error) {
        try {
          database.close();
        } catch (closeError) {
          throw new SqliteExecutionStoreInitializationCleanupError(error, closeError);
        }
        throw error;
      }
      this.database = database;
      this.ownsConnection = true;
      return;
    }

    this.initializeConnection(target, false);
    this.database = target;
    this.ownsConnection = false;
  }

  createExecution(execution: AgentExecution): StoredExecution {
    this.assertOpen();
    const record = this.parseRecord(execution);
    if (record.status !== "pending") {
      throw new InvalidExecutionRecordError(
        "New executions must be created with pending status",
      );
    }

    return this.withTransaction(() => this.createExecutionInTransaction(record));
  }

  /**
   * @internal Transaction-scoped. Requires an already-open transaction on
   * this store's connection (its caller owns BEGIN/COMMIT/ROLLBACK). Not
   * part of the ExecutionStore interface — reserved for the public method
   * above and a future transaction coordinator.
   */
  createExecutionInTransaction(record: AgentExecution): StoredExecution {
    this.assertOpen();
    this.assertWithinTransaction("createExecutionInTransaction");

    const existing = this.database.prepare(`
      SELECT 1 AS found FROM agent_executions WHERE execution_id = ?
    `).get(record.executionId);
    if (existing) throw new DuplicateExecutionError(record.executionId);

    this.validateParentLineage(record);
    this.validateStepAttempt(record);

    const now = new Date().toISOString();
    const json = serializeExecutionJson(record);
    try {
      this.database.prepare(`
        INSERT INTO agent_executions (
          execution_id, workflow_run_id, step_id, agent_id, parent_execution_id,
          correlation_id, attempt, is_retry, status, started_at, completed_at,
          execution_json, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(
        record.executionId,
        record.workflowRunId,
        record.stepId,
        record.agentId,
        record.parentExecutionId ?? null,
        record.correlationId,
        record.attempt,
        record.isRetry ? 1 : 0,
        record.status,
        record.startedAt ?? null,
        record.completedAt ?? null,
        json,
        now,
        now,
      );
    } catch (error) {
      throw this.translateWriteError(error, record);
    }

    return this.mapRow(this.fetchRow(record.executionId));
  }

  getExecution(executionId: string): StoredExecution {
    this.assertOpen();
    return this.mapRow(this.fetchRow(executionId));
  }

  listExecutionsByWorkflow(workflowRunId: string): readonly StoredExecution[] {
    this.assertOpen();
    return this.database.prepare(`
      SELECT * FROM agent_executions
      WHERE workflow_run_id = ?
      ORDER BY created_at ASC, execution_id ASC
    `).all(workflowRunId).map((row) => this.mapRow(row));
  }

  listExecutionsByAgent(agentId: string): readonly StoredExecution[] {
    this.assertOpen();
    return this.database.prepare(`
      SELECT * FROM agent_executions
      WHERE agent_id = ?
      ORDER BY created_at ASC, execution_id ASC
    `).all(agentId).map((row) => this.mapRow(row));
  }

  updateExecution(input: UpdateExecutionInput): StoredExecution {
    this.assertOpen();
    const updated = this.parseRecord(input.execution);
    if (updated.executionId !== input.executionId) {
      throw new InvalidExecutionRecordError(
        "Updated execution ID must match the requested execution ID",
      );
    }

    return this.withTransaction(() => this.updateExecutionInTransaction(input, updated));
  }

  /**
   * @internal Transaction-scoped. Requires an already-open transaction on
   * this store's connection. Not part of the ExecutionStore interface.
   */
  updateExecutionInTransaction(
    input: UpdateExecutionInput,
    updated: AgentExecution,
  ): StoredExecution {
    this.assertOpen();
    this.assertWithinTransaction("updateExecutionInTransaction");

    const current = this.mapRow(this.fetchRow(input.executionId));
    if (current.revision !== input.expectedRevision) {
      throw new ExecutionRevisionConflictError(
        input.executionId,
        input.expectedRevision,
        current.revision,
      );
    }
    this.assertImmutableFields(current.execution, updated);

    const now = new Date().toISOString();
    const json = serializeExecutionJson(updated);
    let result;
    try {
      result = this.database.prepare(`
        UPDATE agent_executions
        SET status = ?, started_at = ?, completed_at = ?, execution_json = ?,
            revision = revision + 1, updated_at = ?
        WHERE execution_id = ? AND revision = ?
      `).run(
        updated.status,
        updated.startedAt ?? null,
        updated.completedAt ?? null,
        json,
        now,
        input.executionId,
        input.expectedRevision,
      );
    } catch (error) {
      throw this.translateWriteError(error, updated);
    }

    if (result.changes !== 1) {
      const latest = this.fetchRow(input.executionId);
      throw new ExecutionRevisionConflictError(
        input.executionId,
        input.expectedRevision,
        readInteger(latest, "revision"),
      );
    }

    return this.mapRow(this.fetchRow(input.executionId));
  }

  listRecoverableExecutions(): readonly StoredExecution[] {
    this.assertOpen();
    return this.database.prepare(`
      SELECT * FROM agent_executions
      WHERE status IN ('pending', 'running', 'failed')
      ORDER BY updated_at ASC, execution_id ASC
    `).all().map((row) => this.mapRow(row));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsConnection) this.database.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new SqliteExecutionStoreClosedError();
  }

  /**
   * Guards every `*InTransaction` method: they must only run while a
   * transaction is already open on this store's connection (either because
   * withTransaction() started one, or because an external caller such as a
   * future transaction coordinator already issued BEGIN on the shared
   * connection this store was constructed with).
   */
  private assertWithinTransaction(operation: string): void {
    if (!this.database.isTransaction) {
      throw new SqliteExecutionStoreTransactionRequiredError(operation);
    }
  }

  private initializeConnection(
    database: DatabaseSync,
    manageDurabilityPragmas: boolean,
  ): void {
    database.exec("PRAGMA foreign_keys = ON");
    const foreignKeys = database.prepare("PRAGMA foreign_keys").get();
    if (!foreignKeys || foreignKeys.foreign_keys !== 1) {
      throw new SqliteExecutionStoreInitializationError(
        "SQLite foreign-key constraints could not be enabled",
      );
    }

    try {
      assertNoUserDefinedTriggers(database);
    } catch (error) {
      throw new SqliteExecutionStoreSchemaVersionError(errorMessage(error));
    }

    if (manageDurabilityPragmas) {
      database.exec("PRAGMA journal_mode = WAL");
      const journalMode = database.prepare("PRAGMA journal_mode").get();
      if (!journalMode || journalMode.journal_mode !== "wal") {
        throw new SqliteExecutionStoreInitializationError(
          "SQLite WAL journal mode could not be enabled",
        );
      }

      database.exec("PRAGMA synchronous = FULL");
      const synchronous = database.prepare("PRAGMA synchronous").get();
      if (!synchronous || synchronous.synchronous !== 2) {
        throw new SqliteExecutionStoreInitializationError(
          "SQLite synchronous FULL durability could not be enabled",
        );
      }
    }

    this.assertSchemaVersion(database);
  }

  private assertSchemaVersion(database: DatabaseSync): void {
    const metadata = database.prepare(`
      SELECT schema_version FROM schema_metadata WHERE singleton_id = 1
    `).get();
    if (!metadata || typeof metadata.schema_version !== "number") {
      throw new SqliteExecutionStoreSchemaVersionError(
        "schema_metadata is missing or does not contain a schema version",
      );
    }
    if (metadata.schema_version !== REQUIRED_SCHEMA_VERSION) {
      throw new SqliteExecutionStoreSchemaVersionError(
        `expected schema version ${REQUIRED_SCHEMA_VERSION}, found ${metadata.schema_version}`,
      );
    }

    const table = database.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_executions'
    `).get();
    if (!table) {
      throw new SqliteExecutionStoreSchemaVersionError(
        'required table "agent_executions" is missing',
      );
    }

    try {
      assertAgentExecutionsTableCompatible(database);
      assertForeignKeysValid(database);
    } catch (error) {
      throw new SqliteExecutionStoreSchemaVersionError(errorMessage(error));
    }
  }

  private withTransaction<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (operationError) {
      try {
        this.database.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new SqliteExecutionStoreRollbackFailureError(operationError, rollbackError);
      }
      throw operationError;
    }
  }

  private fetchRow(executionId: string): SqlRow {
    const row = this.database.prepare(`
      SELECT * FROM agent_executions WHERE execution_id = ?
    `).get(executionId);
    if (!row) throw new ExecutionNotFoundError(executionId);
    return row;
  }

  private validateParentLineage(execution: AgentExecution): void {
    const parentExecutionId = execution.parentExecutionId;
    if (!parentExecutionId) return;
    if (parentExecutionId === execution.executionId) {
      throw new InvalidExecutionLineageError(
        execution.executionId,
        parentExecutionId,
        "an execution cannot be its own parent",
      );
    }

    const seen = new Set<string>([execution.executionId]);
    let currentId: string | undefined = parentExecutionId;
    while (currentId) {
      if (seen.has(currentId)) {
        throw new InvalidExecutionLineageError(
          execution.executionId,
          parentExecutionId,
          `circular ancestry includes execution "${currentId}"`,
        );
      }
      seen.add(currentId);

      const row: SqlRow | undefined = this.database.prepare(`
        SELECT workflow_run_id, parent_execution_id
        FROM agent_executions WHERE execution_id = ?
      `).get(currentId);
      if (!row) {
        if (currentId === parentExecutionId) {
          throw new ExecutionParentNotFoundError(
            execution.executionId,
            parentExecutionId,
          );
        }
        throw new InvalidExecutionLineageError(
          execution.executionId,
          parentExecutionId,
          `ancestry references missing execution "${currentId}"`,
        );
      }

      const workflowRunId = readString(row, "workflow_run_id");
      if (workflowRunId !== execution.workflowRunId) {
        throw new InvalidExecutionLineageError(
          execution.executionId,
          parentExecutionId,
          `parent "${currentId}" belongs to workflow run "${workflowRunId}"`,
        );
      }
      currentId = readOptionalString(row, "parent_execution_id") ?? undefined;
    }
  }

  private validateStepAttempt(execution: AgentExecution): void {
    const sameStep = this.database.prepare(`
      SELECT execution_id, workflow_run_id, step_id, status, attempt
      FROM agent_executions
      WHERE workflow_run_id = ? AND step_id = ?
    `).all(execution.workflowRunId, execution.stepId);

    if (sameStep.some((row) => readInteger(row, "attempt") === execution.attempt)) {
      throw new DuplicateStepAttemptError(
        execution.workflowRunId,
        execution.stepId,
        execution.attempt,
      );
    }

    if (!execution.isRetry) {
      if (sameStep.length > 0) {
        throw new InvalidExecutionRetryError(
          execution.workflowRunId,
          execution.stepId,
          execution.attempt,
          "subsequent executions for the same step must be marked as retries",
        );
      }
      if (execution.attempt !== 1) {
        throw new InvalidExecutionRetryError(
          execution.workflowRunId,
          execution.stepId,
          execution.attempt,
          "the first execution for a step must be attempt 1",
        );
      }
      return;
    }

    const parentRow = execution.parentExecutionId
      ? this.database.prepare(`
          SELECT execution_id, workflow_run_id, step_id, status, attempt
          FROM agent_executions WHERE execution_id = ?
        `).get(execution.parentExecutionId)
      : undefined;
    if (!parentRow || readString(parentRow, "status") !== "failed") {
      throw new InvalidExecutionRetryError(
        execution.workflowRunId,
        execution.stepId,
        execution.attempt,
        "the retry parent must be an existing failed execution",
      );
    }
    if (readString(parentRow, "workflow_run_id") !== execution.workflowRunId ||
      readString(parentRow, "step_id") !== execution.stepId) {
      throw new InvalidExecutionRetryError(
        execution.workflowRunId,
        execution.stepId,
        execution.attempt,
        "the retry parent must belong to the same workflow run and step",
      );
    }

    const latestAttempt = sameStep.reduce<SqlRow | undefined>(
      (latest, row) =>
        !latest || readInteger(row, "attempt") > readInteger(latest, "attempt") ? row : latest,
      undefined,
    );
    if (!latestAttempt ||
      readString(latestAttempt, "execution_id") !== readString(parentRow, "execution_id")) {
      throw new InvalidExecutionRetryError(
        execution.workflowRunId,
        execution.stepId,
        execution.attempt,
        "the retry must reference the latest attempt for the step",
      );
    }
    const parentAttempt = readInteger(parentRow, "attempt");
    if (execution.attempt !== parentAttempt + 1) {
      throw new InvalidExecutionRetryError(
        execution.workflowRunId,
        execution.stepId,
        execution.attempt,
        `the retry must use attempt ${parentAttempt + 1}`,
      );
    }
  }

  private assertImmutableFields(
    current: AgentExecution,
    updated: AgentExecution,
  ): void {
    const fields: readonly (keyof AgentExecution)[] = [
      "workflowRunId",
      "stepId",
      "agentId",
      "parentExecutionId",
      "correlationId",
      "attempt",
      "isRetry",
      "remediationReason",
      "retryOverrideId",
      "input",
    ];
    for (const field of fields) {
      if (!isDeepStrictEqual(current[field], updated[field])) {
        throw new InvalidExecutionRecordError(
          `Execution field "${field}" cannot be changed after creation`,
        );
      }
    }
  }

  private translateWriteError(error: unknown, record: AgentExecution): Error {
    const message = errorMessage(error);
    if (message.includes("UNIQUE constraint failed: agent_executions.execution_id")) {
      return new DuplicateExecutionError(record.executionId);
    }
    if (message.includes(
      "UNIQUE constraint failed: agent_executions.workflow_run_id, agent_executions.step_id, agent_executions.attempt",
    )) {
      return new DuplicateStepAttemptError(
        record.workflowRunId,
        record.stepId,
        record.attempt,
      );
    }
    if (message.includes("FOREIGN KEY constraint failed")) {
      return new ExecutionParentNotFoundError(
        record.executionId,
        record.parentExecutionId ?? "",
      );
    }
    if (message.startsWith("CHECK constraint failed")) {
      return new ExecutionStoreIntegrityError(
        `SQLite rejected execution "${record.executionId}": ${message}`,
      );
    }
    return error instanceof Error ? error : new Error(message);
  }

  private parseRecord(value: unknown): AgentExecution {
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

  private mapRow(row: SqlRow): StoredExecution {
    const executionId = readString(row, "execution_id");
    const json = readString(row, "execution_json");

    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(json);
    } catch (error) {
      throw new CorruptExecutionStoreDataError(
        executionId,
        `execution_json is not valid JSON: ${errorMessage(error)}`,
      );
    }

    const parsed = AgentExecutionSchema.safeParse(parsedValue);
    if (!parsed.success) {
      throw new CorruptExecutionStoreDataError(
        executionId,
        `execution_json failed schema validation: ${parsed.error.issues
          .map((issue) => issue.message)
          .join("; ")}`,
      );
    }
    const execution = parsed.data;

    if (execution.executionId !== executionId ||
      execution.workflowRunId !== readString(row, "workflow_run_id") ||
      execution.stepId !== readString(row, "step_id") ||
      execution.agentId !== readString(row, "agent_id") ||
      (execution.parentExecutionId ?? null) !== readOptionalString(row, "parent_execution_id") ||
      execution.correlationId !== readString(row, "correlation_id") ||
      execution.attempt !== readInteger(row, "attempt") ||
      (execution.isRetry ? 1 : 0) !== readInteger(row, "is_retry") ||
      execution.status !== readString(row, "status") ||
      (execution.startedAt ?? null) !== readOptionalString(row, "started_at") ||
      (execution.completedAt ?? null) !== readOptionalString(row, "completed_at")) {
      throw new CorruptExecutionStoreDataError(
        executionId,
        "execution_json does not match its indexed SQL columns",
      );
    }

    return {
      execution,
      revision: readInteger(row, "revision"),
    };
  }
}
