import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import {
  CheckpointSchema,
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  type Checkpoint,
  type WorkflowDefinition,
  type WorkflowRunId,
  type WorkflowState,
} from "../contracts/workflow";
import {
  LifecycleEventSchema,
  type WorkflowEvent,
} from "../contracts/events";
import {
  CheckpointRevisionMismatchError,
  DuplicateEventError,
  InvalidPersistenceInputError,
  TransactionValidationError,
  WorkflowRevisionConflictError,
  WorkflowRunAlreadyExistsError,
  WorkflowRunMismatchError,
  WorkflowRunNotFoundError,
  WorkflowStoreError,
  validateEventBatch,
  validateWorkflowStoreTransaction,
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

const SCHEMA_VERSION = 7;
const SQLITE_BUSY_TIMEOUT_MS = 5_000;
type SupportedSchemaVersion = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export class SqliteWorkflowStoreClosedError extends WorkflowStoreError {
  constructor() {
    super("SQLITE_STORE_CLOSED", "The SQLite workflow store is closed");
    this.name = "SqliteWorkflowStoreClosedError";
  }
}

export class SqliteWorkflowStoreInitializationError extends WorkflowStoreError {
  constructor(message: string) {
    super("SQLITE_STORE_INITIALIZATION_FAILED", message);
    this.name = "SqliteWorkflowStoreInitializationError";
  }
}

export class SqliteWorkflowStoreSchemaCompatibilityError extends SqliteWorkflowStoreInitializationError {
  constructor(message: string) {
    super(`Incompatible SQLite workflow-store schema: ${message}`);
    this.name = "SqliteWorkflowStoreSchemaCompatibilityError";
  }
}

export class CorruptWorkflowStoreDataError extends WorkflowStoreError {
  readonly entity: string;

  constructor(entity: string, message: string) {
    super("CORRUPT_WORKFLOW_STORE_DATA", `Invalid persisted ${entity}: ${message}`);
    this.name = "CorruptWorkflowStoreDataError";
    this.entity = entity;
  }
}

export class SqliteRollbackFailureError extends WorkflowStoreError {
  readonly operationError: unknown;
  readonly rollbackError: unknown;

  constructor(operationError: unknown, rollbackError: unknown) {
    super(
      "SQLITE_ROLLBACK_FAILED",
      `SQLite operation failed and rollback also failed: ${errorMessage(rollbackError)}`,
    );
    this.name = "SqliteRollbackFailureError";
    this.operationError = operationError;
    this.rollbackError = rollbackError;
  }
}

export class SqliteWorkflowStoreTransactionRequiredError extends WorkflowStoreError {
  constructor(operation: string) {
    super(
      "SQLITE_STORE_TRANSACTION_REQUIRED",
      `"${operation}" must be called within an already-open transaction`,
    );
    this.name = "SqliteWorkflowStoreTransactionRequiredError";
  }
}

export class SqliteInitializationCleanupError extends WorkflowStoreError {
  readonly initializationError: unknown;
  readonly closeError: unknown;

  constructor(initializationError: unknown, closeError: unknown) {
    super(
      "SQLITE_INITIALIZATION_CLEANUP_FAILED",
      `SQLite initialization failed and the connection could not be closed: ${errorMessage(closeError)}`,
    );
    this.name = "SqliteInitializationCleanupError";
    this.initializationError = initializationError;
    this.closeError = closeError;
  }
}

type SqlRow = Record<string, unknown>;

interface ExpectedColumn {
  name: string;
  type: string;
  notNull: boolean;
  primaryKeyPosition: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function quoteSqlIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function assertTableColumns(
  database: DatabaseSync,
  table: string,
  expectedColumns: readonly ExpectedColumn[],
): void {
  const rows = database.prepare(
    `PRAGMA table_info(${quoteSqlIdentifier(table)})`,
  ).all();
  const columns = new Map(rows.map((row) => [
    readString(row, "name"),
    row,
  ]));

  if (rows.length === 0) {
    throw new SqliteWorkflowStoreSchemaCompatibilityError(
      `required table "${table}" is missing`,
    );
  }
  if (rows.length !== expectedColumns.length) {
    throw new SqliteWorkflowStoreSchemaCompatibilityError(
      `table "${table}" has unexpected columns`,
    );
  }

  for (const expected of expectedColumns) {
    const column = columns.get(expected.name);
    if (!column) {
      throw new SqliteWorkflowStoreSchemaCompatibilityError(
        `required column "${table}.${expected.name}" is missing`,
      );
    }

    const actualType = readString(column, "type").toUpperCase();
    const actualNotNull = readInteger(column, "notnull") === 1;
    const actualPrimaryKeyPosition = readInteger(column, "pk");
    if (actualType !== expected.type ||
      actualNotNull !== expected.notNull ||
      actualPrimaryKeyPosition !== expected.primaryKeyPosition) {
      throw new SqliteWorkflowStoreSchemaCompatibilityError(
        `column "${table}.${expected.name}" has an incompatible definition`,
      );
    }
  }
}

function getIndexColumns(database: DatabaseSync, indexName: string): string[] {
  return database.prepare(
    `PRAGMA index_info(${quoteSqlIdentifier(indexName)})`,
  ).all()
    .sort((left, right) => readInteger(left, "seqno") - readInteger(right, "seqno"))
    .map((row) => readString(row, "name"));
}

function hasIndexWithColumns(
  database: DatabaseSync,
  table: string,
  expectedColumns: readonly string[],
  unique: boolean,
): boolean {
  const indexes = database.prepare(
    `PRAGMA index_list(${quoteSqlIdentifier(table)})`,
  ).all();
  return indexes.some((index) =>
    (readInteger(index, "unique") === 1) === unique &&
    isDeepStrictEqual(
      getIndexColumns(database, readString(index, "name")),
      expectedColumns,
    ));
}

function assertNamedIndex(
  database: DatabaseSync,
  name: string,
  table: string,
  expectedColumns: readonly string[],
): void {
  const row = database.prepare(`
    SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?
  `).get(name);
  if (!row ||
    readString(row, "tbl_name") !== table ||
    !isDeepStrictEqual(getIndexColumns(database, name), expectedColumns)) {
    throw new SqliteWorkflowStoreSchemaCompatibilityError(
      `required index "${name}" on "${table}" is missing or incompatible`,
    );
  }
}

function hasCascadeForeignKey(
  database: DatabaseSync,
  table: string,
  column: string,
): boolean {
  return database.prepare(
    `PRAGMA foreign_key_list(${quoteSqlIdentifier(table)})`,
  ).all().some((foreignKey) =>
    readString(foreignKey, "table") === "workflow_runs" &&
    readString(foreignKey, "from") === column &&
    readString(foreignKey, "to") === "workflow_run_id" &&
    readString(foreignKey, "on_delete").toUpperCase() === "CASCADE");
}

function hasCompositeParentForeignKey(database: DatabaseSync): boolean {
  const rows = database.prepare(
    'PRAGMA foreign_key_list("agent_executions")',
  ).all()
    .filter((foreignKey) =>
      readString(foreignKey, "table") === "agent_executions")
    .sort((left, right) =>
      readInteger(left, "seq") - readInteger(right, "seq"));
  return rows.length === 2 &&
    readInteger(rows[0], "id") === readInteger(rows[1], "id") &&
    readString(rows[0], "from") === "workflow_run_id" &&
    readString(rows[0], "to") === "workflow_run_id" &&
    readString(rows[1], "from") === "parent_execution_id" &&
    readString(rows[1], "to") === "execution_id" &&
    readString(rows[0], "on_delete").toUpperCase() === "NO ACTION" &&
    readString(rows[1], "on_delete").toUpperCase() === "NO ACTION";
}

/**
 * Structural compatibility check for the `agent_executions` table (columns,
 * unique indexes, foreign keys, named indexes). Shared by
 * SqliteWorkflowStore's own schema validation and reused by
 * SqliteExecutionStore so both stores enforce the same structure for the
 * table they both depend on.
 */
export function assertAgentExecutionsTableCompatible(database: DatabaseSync): void {
  assertTableColumns(database, "agent_executions", [
    { name: "execution_id", type: "TEXT", notNull: true, primaryKeyPosition: 1 },
    { name: "workflow_run_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
    { name: "step_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
    { name: "agent_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
    { name: "parent_execution_id", type: "TEXT", notNull: false, primaryKeyPosition: 0 },
    { name: "correlation_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
    { name: "attempt", type: "INTEGER", notNull: true, primaryKeyPosition: 0 },
    { name: "is_retry", type: "INTEGER", notNull: true, primaryKeyPosition: 0 },
    { name: "status", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
    { name: "started_at", type: "TEXT", notNull: false, primaryKeyPosition: 0 },
    { name: "completed_at", type: "TEXT", notNull: false, primaryKeyPosition: 0 },
    { name: "execution_json", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
    { name: "revision", type: "INTEGER", notNull: true, primaryKeyPosition: 0 },
    { name: "created_at", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
    { name: "updated_at", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
  ]);

  if (!hasIndexWithColumns(
    database,
    "agent_executions",
    ["workflow_run_id", "execution_id"],
    true,
  ) || !hasIndexWithColumns(
    database,
    "agent_executions",
    ["workflow_run_id", "step_id", "attempt"],
    true,
  )) {
    throw new SqliteWorkflowStoreSchemaCompatibilityError(
      "agent_executions is missing a required unique constraint",
    );
  }

  if (!hasCascadeForeignKey(database, "agent_executions", "workflow_run_id") ||
    !hasCompositeParentForeignKey(database)) {
    throw new SqliteWorkflowStoreSchemaCompatibilityError(
      "agent_executions has incompatible workflow or parent foreign keys",
    );
  }

  assertNamedIndex(
    database,
    "agent_executions_by_workflow",
    "agent_executions",
    ["workflow_run_id", "created_at", "execution_id"],
  );
  assertNamedIndex(
    database,
    "agent_executions_by_agent",
    "agent_executions",
    ["agent_id", "created_at", "execution_id"],
  );
  assertNamedIndex(
    database,
    "agent_executions_recoverable",
    "agent_executions",
    ["status", "updated_at", "execution_id"],
  );
}

function assertApplicationTables(
  database: DatabaseSync,
  expectedTables: readonly string[],
): void {
  const actualTables = database.prepare(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `).all().map((row) => readString(row, "name"));
  if (!isDeepStrictEqual(
    actualTables,
    [...expectedTables].sort((left, right) => left.localeCompare(right)),
  )) {
    throw new SqliteWorkflowStoreSchemaCompatibilityError(
      `unexpected application tables: ${actualTables.join(", ")}`,
    );
  }

  const views = database.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name
  `).all();
  if (views.length > 0) {
    throw new SqliteWorkflowStoreSchemaCompatibilityError(
      `unexpected application views: ${views
        .map((row) => readString(row, "name"))
        .join(", ")}`,
    );
  }
}

export function assertNoUserDefinedTriggers(database: DatabaseSync): void {
  const triggers = database.prepare(`
    SELECT name, tbl_name FROM sqlite_schema
    WHERE type = 'trigger' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `).all();
  if (triggers.length > 0) {
    const descriptions = triggers.map((trigger) =>
      `${readString(trigger, "name")} on ${readString(trigger, "tbl_name")}`);
    throw new SqliteWorkflowStoreSchemaCompatibilityError(
      `user-defined triggers are not supported: ${descriptions.join(", ")}`,
    );
  }
}

export function assertForeignKeysValid(database: DatabaseSync): void {
  const violations = database.prepare("PRAGMA foreign_key_check").all();
  if (violations.length > 0) {
    throw new SqliteWorkflowStoreSchemaCompatibilityError(
      `foreign_key_check found ${violations.length} violation(s)`,
    );
  }
}

function enableAndVerifyForeignKeys(database: DatabaseSync): void {
  database.exec("PRAGMA foreign_keys = ON");
  const foreignKeys = database.prepare("PRAGMA foreign_keys").get();
  if (!foreignKeys || foreignKeys.foreign_keys !== 1) {
    throw new SqliteWorkflowStoreInitializationError(
      "SQLite foreign-key constraints could not be enabled",
    );
  }
}

function readMainDatabaseFile(database: DatabaseSync): string {
  const rows = database.prepare("PRAGMA database_list").all();
  const main = rows.find((row) => row.name === "main");
  const file = main?.file;
  return typeof file === "string" ? file : "";
}

function assertCheckConstraintRejects(
  database: DatabaseSync,
  description: string,
  expectedExpression: string,
  operation: () => void,
): void {
  database.exec("SAVEPOINT schema_constraint_probe");
  let operationError: unknown;
  try {
    operation();
  } catch (error) {
    operationError = error;
  }

  try {
    database.exec("ROLLBACK TO schema_constraint_probe");
    database.exec("RELEASE schema_constraint_probe");
  } catch (rollbackError) {
    throw new SqliteWorkflowStoreSchemaCompatibilityError(
      `Could not roll back semantic constraint probe "${description}": ${errorMessage(rollbackError)}`,
    );
  }

  if (!(operationError instanceof Error) ||
    !operationError.message.startsWith("CHECK constraint failed:") ||
    !operationError.message.toLowerCase().includes(expectedExpression.toLowerCase())) {
    throw new SqliteWorkflowStoreSchemaCompatibilityError(
      `required CHECK constraint "${description}" is missing or incompatible`,
    );
  }
}

function assertSemanticCheckConstraints(
  database: DatabaseSync,
  version: SupportedSchemaVersion,
): void {
  const probe = new DatabaseSync(":memory:", {
    enableForeignKeyConstraints: true,
  });
  const tables = [
    "schema_metadata",
    "workflow_runs",
    "workflow_events",
    "workflow_checkpoints",
    ...(version >= 2 ? ["agent_executions"] : []),
    ...(version >= 4 ? ["workflow_approvals"] : []),
    ...(version >= 5 ? ["retry_override_details"] : []),
    ...(version >= 6 ? ["retry_override_approval_audit"] : []),
    ...(version >= 7 ? ["simulation_runs", "simulation_candidates", "candidate_validation_results", "human_selection_approvals", "debate_sessions"] : []),
  ];

  try {
    for (const table of tables) {
      const row = database.prepare(`
        SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?
      `).get(table);
      if (!row || typeof row.sql !== "string") {
        throw new SqliteWorkflowStoreSchemaCompatibilityError(
          `cannot semantically validate table "${table}"`,
        );
      }
      probe.exec(row.sql);
    }

    probe.prepare(`
      INSERT INTO schema_metadata(singleton_id, schema_version) VALUES (1, ?)
    `).run(version);
    probe.prepare(`
      INSERT INTO workflow_runs (
        workflow_run_id, workflow_id, definition_json, state_json,
        status, revision, created_at, updated_at
      ) VALUES ('probe-run', 'probe-workflow', '{}', '{}', 'pending', 1, 'now', 'now')
    `).run();
    probe.prepare(`
      INSERT INTO workflow_events (
        workflow_run_id, sequence, event_id, event_type, timestamp, event_json
      ) VALUES ('probe-run', 1, 'probe-event', 'workflow.started', 'now', '{}')
    `).run();
    probe.prepare(`
      INSERT INTO workflow_checkpoints (
        workflow_run_id, version, checkpoint_id, state_revision, created_at, checkpoint_json
      ) VALUES ('probe-run', 1, 'probe-checkpoint', 1, 'now', '{}')
    `).run();
    assertCheckConstraintRejects(
      probe,
      "schema_metadata singleton",
      "singleton_id = 1",
      () => probe.prepare(`
        UPDATE schema_metadata SET singleton_id = 2 WHERE singleton_id = 1
      `).run(),
    );
    assertCheckConstraintRejects(
      probe,
      "schema_metadata version",
      "schema_version > 0",
      () => probe.prepare(`
        UPDATE schema_metadata SET schema_version = 0 WHERE singleton_id = 1
      `).run(),
    );
    assertCheckConstraintRejects(
      probe,
      "workflow status",
      "status in",
      () => probe.prepare(`
        UPDATE workflow_runs SET status = 'unsupported' WHERE workflow_run_id = 'probe-run'
      `).run(),
    );
    assertCheckConstraintRejects(
      probe,
      "workflow revision",
      "revision >= 1",
      () => probe.prepare(`
        UPDATE workflow_runs SET revision = 0 WHERE workflow_run_id = 'probe-run'
      `).run(),
    );
    assertCheckConstraintRejects(
      probe,
      "workflow event sequence",
      "sequence > 0",
      () => probe.prepare(`
        UPDATE workflow_events SET sequence = 0 WHERE event_id = 'probe-event'
      `).run(),
    );
    assertCheckConstraintRejects(
      probe,
      "workflow checkpoint version",
      "version > 0",
      () => probe.prepare(`
        UPDATE workflow_checkpoints SET version = 0 WHERE checkpoint_id = 'probe-checkpoint'
      `).run(),
    );
    assertCheckConstraintRejects(
      probe,
      "workflow checkpoint revision",
      "state_revision > 0",
      () => probe.prepare(`
        UPDATE workflow_checkpoints
        SET state_revision = 0 WHERE checkpoint_id = 'probe-checkpoint'
      `).run(),
    );

    if (version >= 2) {
      const insertExecution = probe.prepare(`
        INSERT INTO agent_executions (
          execution_id, workflow_run_id, step_id, agent_id, parent_execution_id,
          correlation_id, attempt, is_retry, status, started_at, completed_at,
          execution_json, revision, created_at, updated_at
        ) VALUES (?, 'probe-run', ?, 'probe-agent', ?, ?, ?, ?, ?, NULL, NULL, '{}', 1, 'now', 'now')
      `);
      insertExecution.run(
        "probe-root",
        "probe-step",
        null,
        "probe-root-correlation",
        1,
        0,
        "failed",
      );
      insertExecution.run(
        "probe-retry",
        "probe-step",
        "probe-root",
        "probe-retry-correlation",
        2,
        1,
        "pending",
      );

      assertCheckConstraintRejects(
        probe,
        "execution attempt",
        "attempt > 0",
        () => insertExecution.run(
          "probe-invalid-attempt",
          "probe-invalid-attempt-step",
          null,
          "probe-invalid-attempt-correlation",
          0,
          0,
          "pending",
        ),
      );
      assertCheckConstraintRejects(
        probe,
        "execution retry boolean",
        "is_retry in",
        () => insertExecution.run(
          "probe-invalid-retry-boolean",
          "probe-invalid-retry-boolean-step",
          null,
          "probe-invalid-retry-boolean-correlation",
          1,
          2,
          "pending",
        ),
      );
      assertCheckConstraintRejects(
        probe,
        "execution status",
        "status in",
        () => insertExecution.run(
          "probe-invalid-status",
          "probe-invalid-status-step",
          null,
          "probe-invalid-status-correlation",
          1,
          0,
          "interrupted",
        ),
      );
      assertCheckConstraintRejects(
        probe,
        "execution revision",
        "revision >= 1",
        () => probe.prepare(`
          UPDATE agent_executions SET revision = 0 WHERE execution_id = 'probe-root'
        `).run(),
      );
      assertCheckConstraintRejects(
        probe,
        "execution JSON validity",
        "json_valid(execution_json)",
        () => probe.prepare(`
          UPDATE agent_executions
          SET execution_json = '{invalid' WHERE execution_id = 'probe-root'
        `).run(),
      );
      assertCheckConstraintRejects(
        probe,
        "execution self-parent",
        "parent_execution_id is null or parent_execution_id <> execution_id",
        () => probe.prepare(`
          UPDATE agent_executions
          SET parent_execution_id = execution_id WHERE execution_id = 'probe-root'
        `).run(),
      );

      if (version === 3) {
        assertCheckConstraintRejects(
          probe,
          "non-retry attempt",
          "is_retry = 0 and attempt = 1",
          () => insertExecution.run(
            "probe-non-retry-attempt-two",
            "probe-non-retry-attempt-two-step",
            null,
            "probe-non-retry-attempt-two-correlation",
            2,
            0,
            "pending",
          ),
        );
        assertCheckConstraintRejects(
          probe,
          "retry attempt",
          "is_retry = 1 and attempt > 1",
          () => insertExecution.run(
            "probe-retry-attempt-one",
            "probe-retry-attempt-one-step",
            "probe-root",
            "probe-retry-attempt-one-correlation",
            1,
            1,
            "pending",
          ),
        );
        assertCheckConstraintRejects(
          probe,
          "retry parent",
          "is_retry = 0 or parent_execution_id is not null",
          () => insertExecution.run(
            "probe-retry-without-parent",
            "probe-retry-without-parent-step",
            null,
            "probe-retry-without-parent-correlation",
            2,
            1,
            "pending",
          ),
        );
      }
    }
  } catch (error) {
    if (error instanceof SqliteWorkflowStoreSchemaCompatibilityError) throw error;
    throw new SqliteWorkflowStoreSchemaCompatibilityError(
      `Could not semantically validate schema constraints: ${errorMessage(error)}`,
    );
  } finally {
    probe.close();
  }
}

function readString(row: SqlRow, column: string): string {
  const value = row[column];
  if (typeof value !== "string") {
    throw new CorruptWorkflowStoreDataError(
      "database row",
      `Expected text column "${column}"`,
    );
  }
  return value;
}

function readInteger(row: SqlRow, column: string): number {
  const value = row[column];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new CorruptWorkflowStoreDataError(
      "database row",
      `Expected safe integer column "${column}"`,
    );
  }
  return value;
}

function parseStoredJson<T>(
  json: string,
  schema: z.ZodType<T>,
  entity: string,
): T {
  let value: unknown;
  try {
    value = JSON.parse(json) as unknown;
  } catch (error) {
    throw new CorruptWorkflowStoreDataError(entity, errorMessage(error));
  }

  const result = schema.safeParse(value);
  if (!result.success) {
    throw new CorruptWorkflowStoreDataError(
      entity,
      result.error.issues.map((issue) => issue.message).join("; "),
    );
  }
  return result.data;
}

function serializeJson(value: unknown, entity: string): string {
  try {
    const json = JSON.stringify(value);
    if (json === undefined) {
      throw new Error("Value is not JSON serializable");
    }
    return json;
  } catch (error) {
    throw new InvalidPersistenceInputError(
      `Could not serialize ${entity}: ${errorMessage(error)}`,
    );
  }
}

function sameWorkflowState(left: WorkflowState, right: WorkflowState): boolean {
  const normalizedLeft = parseStoredJson(
    serializeJson(left, "workflow state"),
    WorkflowStateSchema,
    "workflow state",
  );
  const normalizedRight = parseStoredJson(
    serializeJson(right, "workflow state"),
    WorkflowStateSchema,
    "workflow state",
  );
  return isDeepStrictEqual(normalizedLeft, normalizedRight);
}

function findSchemaFile(): string {
  const candidates = [
    resolve(__dirname, "schema.sql"),
    resolve(__dirname, "../../../src/orchestration/persistence/schema.sql"),
    resolve(process.cwd(), "src/orchestration/persistence/schema.sql"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  throw new SqliteWorkflowStoreInitializationError(
    "Could not locate persistence schema.sql",
  );
}

function findMigrationFile(migrationFile: string): string {
  const candidates = [
    resolve(__dirname, "migrations", migrationFile),
    resolve(__dirname, "../../../src/orchestration/persistence/migrations", migrationFile),
    resolve(process.cwd(), "src/orchestration/persistence/migrations", migrationFile),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  throw new SqliteWorkflowStoreInitializationError(
    `Could not locate persistence migration ${migrationFile}`,
  );
}

export class SqliteWorkflowStore implements WorkflowStore {
  readonly databasePath: string;

  private readonly database: DatabaseSync;
  private readonly ownsConnection: boolean;
  private closed = false;

  /**
   * Accepts either a file path (this store opens and OWNS the connection;
   * close() closes it, and schema is initialized/migrated as needed) or an
   * already-open DatabaseSync (the caller OWNS the connection; this store
   * never sets durability pragmas on it and close() never closes it). An
   * injected connection must already be initialized to the current schema version —
   * it is verified, never silently initialized, migrated, or rebuilt.
   */
  constructor(target: string | DatabaseSync) {
    if (typeof target === "string") {
      if (!target.trim() || target === ":memory:") {
        throw new InvalidPersistenceInputError(
          "A non-empty file-backed SQLite database path is required",
        );
      }

      this.databasePath = resolve(target);
      mkdirSync(dirname(this.databasePath), { recursive: true });

      const database = new DatabaseSync(this.databasePath, {
        enableForeignKeyConstraints: true,
        timeout: SQLITE_BUSY_TIMEOUT_MS,
      });

      try {
        enableAndVerifyForeignKeys(database);

        database.exec("PRAGMA journal_mode = WAL");
        const journalMode = database.prepare("PRAGMA journal_mode").get();
        if (!journalMode || journalMode.journal_mode !== "wal") {
          throw new SqliteWorkflowStoreInitializationError(
            "SQLite WAL journal mode could not be enabled",
          );
        }

        database.exec("PRAGMA synchronous = FULL");
        const synchronous = database.prepare("PRAGMA synchronous").get();
        if (!synchronous || synchronous.synchronous !== 2) {
          throw new SqliteWorkflowStoreInitializationError(
            "SQLite synchronous FULL durability could not be enabled",
          );
        }

        this.initializeSchema(database);
      } catch (error) {
        try {
          database.close();
        } catch (closeError) {
          throw new SqliteInitializationCleanupError(error, closeError);
        }
        throw error;
      }

      this.database = database;
      this.ownsConnection = true;
      return;
    }

    const database = target;
    enableAndVerifyForeignKeys(database);
    this.assertInjectedConnectionReady(database);
    this.databasePath = readMainDatabaseFile(database);
    this.database = database;
    this.ownsConnection = false;
  }

  createWorkflowRun(input: CreateWorkflowRunInput): WorkflowRunRecord {
    this.assertOpen();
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

    return this.withTransaction(() =>
      this.createWorkflowRunInTransaction(input, definition, state));
  }

  /**
   * @internal Transaction-scoped. Requires an already-open transaction on
   * this store's connection (its caller owns BEGIN/COMMIT/ROLLBACK). Not
   * part of the WorkflowStore interface — reserved for the public method
   * above and a future transaction coordinator.
   */
  createWorkflowRunInTransaction(
    input: CreateWorkflowRunInput,
    definition: WorkflowDefinition,
    state: WorkflowState,
  ): WorkflowRunRecord {
    this.assertOpen();
    this.assertWithinTransaction("createWorkflowRunInTransaction");

    if (this.hasRun(input.workflowRunId)) {
      throw new WorkflowRunAlreadyExistsError(input.workflowRunId);
    }

    const createdAt = state.startedAt;
    const updatedAt = state.updatedAt;
    this.database.prepare(`
      INSERT INTO workflow_runs (
        workflow_run_id, workflow_id, definition_json, state_json,
        status, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      input.workflowRunId,
      definition.id,
      serializeJson(definition, "workflow definition"),
      serializeJson(state, "workflow state"),
      state.status,
      createdAt,
      updatedAt,
    );

    return {
      definition,
      state,
      revision: 1,
      createdAt,
      updatedAt,
      latestCheckpoint: null,
    };
  }

  getWorkflowState(workflowRunId: WorkflowRunId): WorkflowRunRecord {
    this.assertOpen();
    const row = this.getRunRow(workflowRunId);
    return this.mapRunRow(row);
  }

  updateWorkflowState(input: UpdateWorkflowStateInput): PersistedWorkflowState {
    this.assertOpen();
    const state = WorkflowStateSchema.parse(input.state);
    if (state.workflowRunId !== input.workflowRunId) {
      throw new WorkflowRunMismatchError(input.workflowRunId, state.workflowRunId);
    }

    return this.withTransaction(() => this.updateWorkflowStateInTransaction(input, state));
  }

  /**
   * @internal Transaction-scoped. Requires an already-open transaction on
   * this store's connection. Not part of the WorkflowStore interface.
   */
  updateWorkflowStateInTransaction(
    input: UpdateWorkflowStateInput,
    state: WorkflowState,
  ): PersistedWorkflowState {
    this.assertOpen();
    this.assertWithinTransaction("updateWorkflowStateInTransaction");

    const row = this.getRunRow(input.workflowRunId);
    const actualRevision = readInteger(row, "revision");
    if (actualRevision !== input.expectedRevision) {
      throw new WorkflowRevisionConflictError(
        input.workflowRunId,
        input.expectedRevision,
        actualRevision,
      );
    }
    if (readString(row, "workflow_id") !== state.workflowId) {
      throw new InvalidPersistenceInputError(
        "Workflow state workflowId does not match the stored definition",
      );
    }

    const result = this.database.prepare(`
      UPDATE workflow_runs
      SET state_json = ?, status = ?, updated_at = ?, revision = revision + 1
      WHERE workflow_run_id = ? AND revision = ?
    `).run(
      serializeJson(state, "workflow state"),
      state.status,
      state.updatedAt,
      input.workflowRunId,
      input.expectedRevision,
    );
    if (result.changes !== 1) {
      const latest = this.getRunRow(input.workflowRunId);
      throw new WorkflowRevisionConflictError(
        input.workflowRunId,
        input.expectedRevision,
        readInteger(latest, "revision"),
      );
    }

    return {
      state,
      revision: input.expectedRevision + 1,
    };
  }

  appendLifecycleEvents(
    input: AppendLifecycleEventsInput,
  ): readonly WorkflowEvent[] {
    this.assertOpen();
    const events = input.events.map((event) => LifecycleEventSchema.parse(event));

    return this.withTransaction(() => this.appendLifecycleEventsInTransaction(input, events));
  }

  /**
   * @internal Transaction-scoped. Requires an already-open transaction on
   * this store's connection. Not part of the WorkflowStore interface.
   */
  appendLifecycleEventsInTransaction(
    input: AppendLifecycleEventsInput,
    events: readonly WorkflowEvent[],
  ): readonly WorkflowEvent[] {
    this.assertOpen();
    this.assertWithinTransaction("appendLifecycleEventsInTransaction");

    const run = this.getRunRow(input.workflowRunId);
    const workflowId = readString(run, "workflow_id");
    const existing = this.database.prepare(`
      SELECT event_id, MAX(sequence) AS max_sequence
      FROM workflow_events
      WHERE workflow_run_id = ?
    `).get(input.workflowRunId);
    const existingEventIds = this.database.prepare(`
      SELECT event_id FROM workflow_events WHERE workflow_run_id = ?
    `).all(input.workflowRunId).map((row) => readString(row, "event_id"));
    const maxSequence = existing?.max_sequence;
    const existingSequences = typeof maxSequence === "number" && maxSequence > 0
      ? [maxSequence]
      : [];

    validateEventBatch(
      input.workflowRunId,
      input.expectedNextSequence,
      events,
      existingEventIds,
      existingSequences,
    );
    for (const event of events) {
      if (event.workflowId !== workflowId) {
        throw new TransactionValidationError(
          input.workflowRunId,
          `Event workflowId "${event.workflowId}" does not match "${workflowId}"`,
        );
      }
    }

    this.insertEvents(events);
    return events;
  }

  getLifecycleEvents(
    workflowRunId: WorkflowRunId,
    afterSequence: number,
  ): readonly WorkflowEvent[] {
    this.assertOpen();
    const run = this.getRunRow(workflowRunId);
    const workflowId = readString(run, "workflow_id");
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
      throw new InvalidPersistenceInputError(
        "afterSequence must be a non-negative safe integer",
      );
    }

    return this.database.prepare(`
      SELECT workflow_run_id, sequence, event_id, event_type, event_json
      FROM workflow_events
      WHERE workflow_run_id = ? AND sequence > ?
      ORDER BY sequence ASC
    `).all(workflowRunId, afterSequence).map((row) => {
      const event = parseStoredJson(
        readString(row, "event_json"),
        LifecycleEventSchema,
        "workflow event",
      );
      if (event.workflowRunId !== readString(row, "workflow_run_id") ||
        event.workflowRunId !== workflowRunId ||
        event.workflowId !== workflowId ||
        event.eventId !== readString(row, "event_id") ||
        event.sequence !== readInteger(row, "sequence") ||
        event.type !== readString(row, "event_type")) {
        throw new CorruptWorkflowStoreDataError(
          "workflow event",
          "JSON identity, sequence, or type does not match its database row",
        );
      }
      return event;
    });
  }

  saveCheckpoint(input: SaveCheckpointInput): Checkpoint {
    this.assertOpen();
    const checkpoint = CheckpointSchema.parse(input.checkpoint);
    return this.withTransaction(() => this.saveCheckpointInTransaction(input, checkpoint));
  }

  /**
   * @internal Transaction-scoped. Requires an already-open transaction on
   * this store's connection. Not part of the WorkflowStore interface.
   */
  saveCheckpointInTransaction(input: SaveCheckpointInput, checkpoint: Checkpoint): Checkpoint {
    this.assertOpen();
    this.assertWithinTransaction("saveCheckpointInTransaction");

    const row = this.getRunRow(checkpoint.workflowRunId);
    const actualRevision = readInteger(row, "revision");
    if (actualRevision !== input.expectedRevision) {
      throw new WorkflowRevisionConflictError(
        checkpoint.workflowRunId,
        input.expectedRevision,
        actualRevision,
      );
    }
    if (checkpoint.stateRevision !== input.expectedRevision) {
      throw new CheckpointRevisionMismatchError(
        checkpoint.workflowRunId,
        input.expectedRevision,
        checkpoint.stateRevision,
      );
    }
    this.validateCheckpointIdentity(checkpoint, row);
    const currentState = parseStoredJson(
      readString(row, "state_json"),
      WorkflowStateSchema,
      "workflow state",
    );
    if (!sameWorkflowState(checkpoint.state, currentState)) {
      throw new TransactionValidationError(
        checkpoint.workflowRunId,
        "Checkpoint state does not match the workflow state at the expected revision",
      );
    }

    this.insertCheckpoint(checkpoint);
    return checkpoint;
  }

  getLatestCheckpoint(workflowRunId: WorkflowRunId): Checkpoint | null {
    this.assertOpen();
    this.getRunRow(workflowRunId);
    return this.loadLatestCheckpoint(workflowRunId);
  }

  listRecoverableWorkflows(): readonly WorkflowRunRecord[] {
    this.assertOpen();
    return this.database.prepare(`
      SELECT workflow_run_id, workflow_id, definition_json, state_json,
             status, revision, created_at, updated_at
      FROM workflow_runs
      WHERE status IN ('running', 'failed', 'awaiting_approval')
      ORDER BY updated_at ASC, workflow_run_id ASC
    `).all().map((row) => this.mapRunRow(row));
  }

  executeTransaction(
    transaction: WorkflowStoreTransaction,
  ): WorkflowStoreTransactionResult {
    this.assertOpen();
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

    return this.withTransaction(() => this.executeTransactionInTransaction(normalized));
  }

  /**
   * @internal Transaction-scoped. Requires an already-open transaction on
   * this store's connection. Not part of the WorkflowStore interface.
   */
  executeTransactionInTransaction(
    normalized: WorkflowStoreTransaction,
  ): WorkflowStoreTransactionResult {
    this.assertOpen();
    this.assertWithinTransaction("executeTransactionInTransaction");

    const { state, events, checkpoint } = normalized;
    const run = this.getRunRow(normalized.workflowRunId);
    const actualRevision = readInteger(run, "revision");
    const eventRows = this.database.prepare(`
      SELECT event_id, sequence FROM workflow_events
      WHERE workflow_run_id = ?
    `).all(normalized.workflowRunId);
    const existingIds = eventRows.map((row) => readString(row, "event_id"));
    const existingSequences = eventRows.map((row) => readInteger(row, "sequence"));

    validateWorkflowStoreTransaction(
      normalized,
      existingIds,
      existingSequences,
      actualRevision,
    );
    if (state.workflowId !== readString(run, "workflow_id")) {
      throw new TransactionValidationError(
        normalized.workflowRunId,
        "Workflow state workflowId does not match the stored definition",
      );
    }
    for (const event of events) {
      if (event.workflowId !== state.workflowId) {
        throw new TransactionValidationError(
          normalized.workflowRunId,
          `Event workflowId "${event.workflowId}" does not match workflow state`,
        );
      }
    }
    if (checkpoint) {
      this.validateCheckpointIdentity(checkpoint, run);
      if (!sameWorkflowState(checkpoint.state, state)) {
        throw new TransactionValidationError(
          normalized.workflowRunId,
          "Checkpoint state does not match transaction state",
        );
      }
      this.validateNextCheckpointVersion(checkpoint);
    }

    const update = this.database.prepare(`
      UPDATE workflow_runs
      SET state_json = ?, status = ?, updated_at = ?, revision = revision + 1
      WHERE workflow_run_id = ? AND revision = ?
    `).run(
      serializeJson(state, "workflow state"),
      state.status,
      state.updatedAt,
      normalized.workflowRunId,
      normalized.expectedRevision,
    );
    if (update.changes !== 1) {
      throw new WorkflowRevisionConflictError(
        normalized.workflowRunId,
        normalized.expectedRevision,
        actualRevision,
      );
    }

    this.insertEvents(events);
    if (checkpoint) this.insertCheckpoint(checkpoint);

    return {
      state: {
        state,
        revision: normalized.expectedRevision + 1,
      },
      events,
      checkpoint,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsConnection) this.database.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new SqliteWorkflowStoreClosedError();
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
      throw new SqliteWorkflowStoreTransactionRequiredError(operation);
    }
  }

  /**
   * Verifies an injected, caller-owned connection is already at schema
   * current schema version with a compatible schema. Never initializes, migrates, or
   * rewrites the database — incompatible or uninitialized databases are
   * rejected with a typed schema-compatibility error.
   */
  private assertInjectedConnectionReady(database: DatabaseSync): void {
    assertNoUserDefinedTriggers(database);

    const metadataTable = database.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'schema_metadata'
    `).get();
    if (!metadataTable) {
      throw new SqliteWorkflowStoreSchemaCompatibilityError(
        "an injected connection must already be initialized; schema_metadata is missing",
      );
    }

    assertTableColumns(database, "schema_metadata", [
      { name: "singleton_id", type: "INTEGER", notNull: false, primaryKeyPosition: 1 },
      { name: "schema_version", type: "INTEGER", notNull: true, primaryKeyPosition: 0 },
    ]);
    const versionRows = database.prepare(`
      SELECT singleton_id, schema_version
      FROM schema_metadata ORDER BY singleton_id
    `).all();
    if (versionRows.length !== 1 ||
      readInteger(versionRows[0], "singleton_id") !== 1) {
      throw new SqliteWorkflowStoreSchemaCompatibilityError(
        "schema_metadata must contain exactly one singleton version row",
      );
    }

    const version = readInteger(versionRows[0], "schema_version");
    if (version !== SCHEMA_VERSION) {
      throw new SqliteWorkflowStoreSchemaCompatibilityError(
        `an injected connection must already be at schema version ${SCHEMA_VERSION}; found ${version}`,
      );
    }

    this.validateSchemaCompatibility(database, SCHEMA_VERSION);
    assertForeignKeysValid(database);
  }

  private withTransaction<T>(operation: () => T): T {
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (operationError) {
      try {
        this.database.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new SqliteRollbackFailureError(operationError, rollbackError);
      }
      throw operationError;
    }
  }

  private initializeSchema(database: DatabaseSync): void {
    assertNoUserDefinedTriggers(database);
    try {
      database.exec("BEGIN IMMEDIATE");
      const metadataTable = database.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name = 'schema_metadata'
      `).get();

      if (!metadataTable) {
        const existingObjects = database.prepare(`
          SELECT name FROM sqlite_master
          WHERE (type = 'table' AND name NOT LIKE 'sqlite_%')
             OR type = 'view'
        `).all();
        if (existingObjects.length > 0) {
          throw new SqliteWorkflowStoreInitializationError(
            "Existing database has application objects but no schema metadata; refusing implicit migration",
          );
        }

        database.exec(readFileSync(findSchemaFile(), "utf8"));
        database.prepare(`
          INSERT INTO schema_metadata(singleton_id, schema_version) VALUES (1, ?)
        `).run(SCHEMA_VERSION);
        this.validateSchemaCompatibility(database, SCHEMA_VERSION);
        assertForeignKeysValid(database);
        database.exec("COMMIT");
        return;
      }

      assertTableColumns(database, "schema_metadata", [
        { name: "singleton_id", type: "INTEGER", notNull: false, primaryKeyPosition: 1 },
        { name: "schema_version", type: "INTEGER", notNull: true, primaryKeyPosition: 0 },
      ]);
      const versionRows = database.prepare(`
        SELECT singleton_id, schema_version
        FROM schema_metadata ORDER BY singleton_id
      `).all();
      if (versionRows.length !== 1 ||
        readInteger(versionRows[0], "singleton_id") !== 1) {
        throw new SqliteWorkflowStoreSchemaCompatibilityError(
          "schema_metadata must contain exactly one singleton version row",
        );
      }

      let version = readInteger(versionRows[0], "schema_version");
      if (version < 1 || version > SCHEMA_VERSION) {
        throw new SqliteWorkflowStoreInitializationError(
          `Unsupported schema version ${version}; this build supports ${SCHEMA_VERSION}`,
        );
      }

      if (version < SCHEMA_VERSION) {
        assertNoUserDefinedTriggers(database);
      }

      if (version === 1) {
        this.validateSchemaCompatibility(database, 1);
        database.exec(readFileSync(findMigrationFile("1-to-2.sql"), "utf8"));
        const updated = database.prepare(`
          UPDATE schema_metadata
          SET schema_version = 2
          WHERE singleton_id = 1 AND schema_version = 1
        `).run();
        if (updated.changes !== 1) {
          throw new SqliteWorkflowStoreSchemaCompatibilityError(
            "schema version changed while applying migration 1-to-2",
          );
        }
        this.validateSchemaCompatibility(database, 2);
        assertForeignKeysValid(database);
        version = 2;
      }

      if (version === 2) {
        assertNoUserDefinedTriggers(database);
        this.validateSchemaCompatibility(database, 2);
        database.exec("PRAGMA defer_foreign_keys = ON");
        database.exec(readFileSync(findMigrationFile("2-to-3.sql"), "utf8"));
        const updated = database.prepare(`
          UPDATE schema_metadata
          SET schema_version = 3
          WHERE singleton_id = 1 AND schema_version = 2
        `).run();
        if (updated.changes !== 1) {
          throw new SqliteWorkflowStoreSchemaCompatibilityError(
            "schema version changed while applying migration 2-to-3",
          );
        }
        version = 3;
      }

      if (version === 3) {
        assertNoUserDefinedTriggers(database);
        this.validateSchemaCompatibility(database, 3);
        database.exec(readFileSync(findMigrationFile("3-to-4.sql"), "utf8"));
        const updated = database.prepare(`
          UPDATE schema_metadata
          SET schema_version = 4
          WHERE singleton_id = 1 AND schema_version = 3
        `).run();
        if (updated.changes !== 1) {
          throw new SqliteWorkflowStoreSchemaCompatibilityError(
            "schema version changed while applying migration 3-to-4",
          );
        }
        version = 4;
      }

      if (version === 4) {
        assertNoUserDefinedTriggers(database);
        this.validateSchemaCompatibility(database, 4);
        database.exec(readFileSync(findMigrationFile("4-to-5.sql"), "utf8"));
        const updated = database.prepare(`
          UPDATE schema_metadata
          SET schema_version = 5
          WHERE singleton_id = 1 AND schema_version = 4
        `).run();
        if (updated.changes !== 1) {
          throw new SqliteWorkflowStoreSchemaCompatibilityError(
            "schema version changed while applying migration 4-to-5",
          );
        }
        version = 5;
      }

      if (version === 5) {
        assertNoUserDefinedTriggers(database);
        this.validateSchemaCompatibility(database, 5);
        database.exec(readFileSync(findMigrationFile("5-to-6.sql"), "utf8"));
        const updated = database.prepare(`
          UPDATE schema_metadata
          SET schema_version = 6
          WHERE singleton_id = 1 AND schema_version = 5
        `).run();
        if (updated.changes !== 1) {
          throw new SqliteWorkflowStoreSchemaCompatibilityError(
            "schema version changed while applying migration 5-to-6",
          );
        }
        version = 6;
      }

      if (version === 6) {
        assertNoUserDefinedTriggers(database);
        this.validateSchemaCompatibility(database, 6);
        database.exec(readFileSync(findMigrationFile("6-to-7.sql"), "utf8"));
        const updated = database.prepare(`
          UPDATE schema_metadata
          SET schema_version = 7
          WHERE singleton_id = 1 AND schema_version = 6
        `).run();
        if (updated.changes !== 1) {
          throw new SqliteWorkflowStoreSchemaCompatibilityError(
            "schema version changed while applying migration 6-to-7",
          );
        }
        version = 7;
      }

      if (version === 3) {
        assertNoUserDefinedTriggers(database);
        this.validateSchemaCompatibility(database, 3);
        database.exec(readFileSync(findMigrationFile("3-to-4.sql"), "utf8"));
        const updated = database.prepare(`
          UPDATE schema_metadata
          SET schema_version = 4
          WHERE singleton_id = 1 AND schema_version = 3
        `).run();
        if (updated.changes !== 1) {
          throw new SqliteWorkflowStoreSchemaCompatibilityError(
            "schema version changed while applying migration 3-to-4",
          );
        }
        version = 4;
      }

      this.validateSchemaCompatibility(database, SCHEMA_VERSION);
      assertForeignKeysValid(database);
      database.exec("COMMIT");
    } catch (operationError) {
      if (database.isTransaction) {
        try {
          database.exec("ROLLBACK");
        } catch (rollbackError) {
          throw new SqliteRollbackFailureError(operationError, rollbackError);
        }
      }
      throw operationError;
    }
  }

  private validateSchemaCompatibility(
    database: DatabaseSync,
    version: SupportedSchemaVersion,
  ): void {
    const expectedTables = [
      "schema_metadata",
      "workflow_runs",
      "workflow_events",
      "workflow_checkpoints",
      ...(version >= 2 ? ["agent_executions"] : []),
      ...(version >= 4 ? ["workflow_approvals"] : []),
      ...(version >= 5 ? ["retry_override_details"] : []),
      ...(version >= 6 ? ["retry_override_approval_audit"] : []),
      ...(version >= 7 ? ["simulation_runs", "simulation_candidates", "candidate_validation_results", "human_selection_approvals", "debate_sessions"] : []),
    ];
    assertApplicationTables(database, expectedTables);

    assertTableColumns(database, "schema_metadata", [
      { name: "singleton_id", type: "INTEGER", notNull: false, primaryKeyPosition: 1 },
      { name: "schema_version", type: "INTEGER", notNull: true, primaryKeyPosition: 0 },
    ]);
    const metadataRows = database.prepare(`
      SELECT singleton_id, schema_version FROM schema_metadata
    `).all();
    if (metadataRows.length !== 1 ||
      readInteger(metadataRows[0], "singleton_id") !== 1 ||
      readInteger(metadataRows[0], "schema_version") !== version) {
      throw new SqliteWorkflowStoreSchemaCompatibilityError(
        `schema_metadata must contain exactly one version-${version} row`,
      );
    }
    assertTableColumns(database, "workflow_runs", [
      { name: "workflow_run_id", type: "TEXT", notNull: true, primaryKeyPosition: 1 },
      { name: "workflow_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
      { name: "definition_json", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
      { name: "state_json", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
      { name: "status", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
      { name: "revision", type: "INTEGER", notNull: true, primaryKeyPosition: 0 },
      { name: "created_at", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
      { name: "updated_at", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
    ]);
    assertTableColumns(database, "workflow_events", [
      { name: "workflow_run_id", type: "TEXT", notNull: true, primaryKeyPosition: 1 },
      { name: "sequence", type: "INTEGER", notNull: true, primaryKeyPosition: 2 },
      { name: "event_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
      { name: "event_type", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
      { name: "timestamp", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
      { name: "event_json", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
    ]);
    assertTableColumns(database, "workflow_checkpoints", [
      { name: "workflow_run_id", type: "TEXT", notNull: true, primaryKeyPosition: 1 },
      { name: "version", type: "INTEGER", notNull: true, primaryKeyPosition: 2 },
      { name: "checkpoint_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
      { name: "state_revision", type: "INTEGER", notNull: true, primaryKeyPosition: 0 },
      { name: "created_at", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
      { name: "checkpoint_json", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
    ]);

    if (!hasIndexWithColumns(
      database,
      "workflow_events",
      ["workflow_run_id", "event_id"],
      true,
    )) {
      throw new SqliteWorkflowStoreSchemaCompatibilityError(
        "workflow_events is missing its run-scoped unique event ID constraint",
      );
    }
    if (!hasIndexWithColumns(
      database,
      "workflow_checkpoints",
      ["workflow_run_id", "checkpoint_id"],
      true,
    )) {
      throw new SqliteWorkflowStoreSchemaCompatibilityError(
        "workflow_checkpoints is missing its run-scoped unique checkpoint ID constraint",
      );
    }
    if (!hasCascadeForeignKey(database, "workflow_events", "workflow_run_id") ||
      !hasCascadeForeignKey(database, "workflow_checkpoints", "workflow_run_id")) {
      throw new SqliteWorkflowStoreSchemaCompatibilityError(
        "workflow events and checkpoints must reference workflow_runs with ON DELETE CASCADE",
      );
    }

    assertNamedIndex(
      database,
      "workflow_runs_recoverable",
      "workflow_runs",
      ["status", "updated_at"],
    );
    assertNamedIndex(
      database,
      "workflow_events_by_timestamp",
      "workflow_events",
      ["workflow_run_id", "timestamp"],
    );
    assertNamedIndex(
      database,
      "workflow_checkpoints_latest",
      "workflow_checkpoints",
      ["workflow_run_id", "version"],
    );

    if (version >= 2) {
      assertAgentExecutionsTableCompatible(database);
    }
    if (version >= 4) {
      assertTableColumns(database, "workflow_approvals", [
        { name: "approval_id", type: "TEXT", notNull: true, primaryKeyPosition: 1 },
        { name: "workflow_run_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "step_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "reason", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "requested_by", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "requested_at", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "expires_at", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "outcome", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "decided_by", type: "TEXT", notNull: false, primaryKeyPosition: 0 },
        { name: "decided_at", type: "TEXT", notNull: false, primaryKeyPosition: 0 },
        { name: "decision_reason", type: "TEXT", notNull: false, primaryKeyPosition: 0 },
      ]);
      if (!hasCascadeForeignKey(database, "workflow_approvals", "workflow_run_id")) {
        throw new SqliteWorkflowStoreSchemaCompatibilityError(
          "workflow_approvals has an incompatible workflow foreign key",
        );
      }
      assertNamedIndex(database, "workflow_approvals_by_workflow", "workflow_approvals", ["workflow_run_id", "requested_at", "approval_id"]);
      assertNamedIndex(database, "workflow_approvals_pending", "workflow_approvals", ["outcome", "expires_at", "approval_id"]);
    }
    if (version >= 5) {
      assertTableColumns(database, "retry_override_details", [
        { name: "override_id", type: "TEXT", notNull: true, primaryKeyPosition: 1 },
        { name: "workflow_run_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "failed_execution_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "agent_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "agent_name", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "original_max_attempts", type: "INTEGER", notNull: true, primaryKeyPosition: 0 },
        { name: "authorized_additional_attempts", type: "INTEGER", notNull: true, primaryKeyPosition: 0 },
        { name: "original_failure_code", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "original_failure_message", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "remediation_reason", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "consumed", type: "INTEGER", notNull: true, primaryKeyPosition: 0 },
        { name: "consumed_at", type: "TEXT", notNull: false, primaryKeyPosition: 0 },
      ]);
      assertNamedIndex(
        database,
        "retry_override_details_by_execution",
        "retry_override_details",
        ["workflow_run_id", "failed_execution_id"],
      );
      if (!hasIndexWithColumns(
        database,
        "retry_override_details",
        ["workflow_run_id", "failed_execution_id"],
        true,
      )) {
        throw new SqliteWorkflowStoreSchemaCompatibilityError(
          "retry_override_details is missing its unique failed-execution constraint",
        );
      }
      const overrideForeignKeys = database.prepare(
        'PRAGMA foreign_key_list("retry_override_details")',
      ).all();
      const approvalReference = overrideForeignKeys.some((foreignKey) =>
        readString(foreignKey, "table") === "workflow_approvals" &&
        readString(foreignKey, "from") === "override_id" &&
        readString(foreignKey, "to") === "approval_id" &&
        readString(foreignKey, "on_delete").toUpperCase() === "CASCADE");
      const executionReference = overrideForeignKeys
        .filter((foreignKey) => readString(foreignKey, "table") === "agent_executions")
        .sort((left, right) => readInteger(left, "seq") - readInteger(right, "seq"));
      if (!approvalReference ||
        executionReference.length !== 2 ||
        readString(executionReference[0], "from") !== "workflow_run_id" ||
        readString(executionReference[0], "to") !== "workflow_run_id" ||
        readString(executionReference[1], "from") !== "failed_execution_id" ||
        readString(executionReference[1], "to") !== "execution_id") {
        throw new SqliteWorkflowStoreSchemaCompatibilityError(
          "retry_override_details has incompatible approval or execution foreign keys",
        );
      }
    }
    if (version >= 6) {
      assertTableColumns(database, "retry_override_approval_audit", [
        { name: "approval_id", type: "TEXT", notNull: true, primaryKeyPosition: 1 },
        { name: "retry_override_id", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "payload_version", type: "INTEGER", notNull: true, primaryKeyPosition: 0 },
        { name: "canonical_payload", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "signature", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "key_fingerprint", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "nonce", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "verified_at", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
        { name: "audit_metadata", type: "TEXT", notNull: true, primaryKeyPosition: 0 },
      ]);
      assertNamedIndex(
        database,
        "retry_override_approval_audit_by_actor",
        "retry_override_approval_audit",
        ["key_fingerprint", "verified_at"],
      );
      for (const column of ["retry_override_id", "signature", "nonce"]) {
        if (!hasIndexWithColumns(
          database,
          "retry_override_approval_audit",
          [column],
          true,
        )) {
          throw new SqliteWorkflowStoreSchemaCompatibilityError(
            `retry_override_approval_audit is missing its unique ${column} constraint`,
          );
        }
      }
      const auditForeignKeys = database.prepare(
        'PRAGMA foreign_key_list("retry_override_approval_audit")',
      ).all();
      if (!auditForeignKeys.some((foreignKey) =>
        readString(foreignKey, "table") === "workflow_approvals" &&
        readString(foreignKey, "from") === "approval_id" &&
        readString(foreignKey, "to") === "approval_id") ||
        !auditForeignKeys.some((foreignKey) =>
          readString(foreignKey, "table") === "retry_override_details" &&
          readString(foreignKey, "from") === "retry_override_id" &&
          readString(foreignKey, "to") === "override_id")) {
        throw new SqliteWorkflowStoreSchemaCompatibilityError(
          "retry_override_approval_audit has incompatible approval or override foreign keys",
        );
      }
    }

    assertSemanticCheckConstraints(database, version);
  }

  private hasRun(workflowRunId: WorkflowRunId): boolean {
    return this.database.prepare(`
      SELECT 1 AS found FROM workflow_runs WHERE workflow_run_id = ?
    `).get(workflowRunId) !== undefined;
  }

  private getRunRow(workflowRunId: WorkflowRunId): SqlRow {
    const row = this.database.prepare(`
      SELECT workflow_run_id, workflow_id, definition_json, state_json,
             status, revision, created_at, updated_at
      FROM workflow_runs WHERE workflow_run_id = ?
    `).get(workflowRunId);
    if (!row) throw new WorkflowRunNotFoundError(workflowRunId);
    return row;
  }

  private mapRunRow(row: SqlRow): WorkflowRunRecord {
    const workflowRunId = readString(row, "workflow_run_id");
    const definition = parseStoredJson(
      readString(row, "definition_json"),
      WorkflowDefinitionSchema,
      "workflow definition",
    );
    const state = parseStoredJson(
      readString(row, "state_json"),
      WorkflowStateSchema,
      "workflow state",
    );
    if (state.workflowRunId !== workflowRunId ||
      state.workflowId !== definition.id ||
      readString(row, "workflow_id") !== definition.id ||
      state.status !== readString(row, "status")) {
      throw new CorruptWorkflowStoreDataError(
        "workflow run",
        "stored workflow identity or status is inconsistent",
      );
    }

    return {
      definition,
      state,
      revision: readInteger(row, "revision"),
      createdAt: readString(row, "created_at"),
      updatedAt: readString(row, "updated_at"),
      latestCheckpoint: this.loadLatestCheckpoint(workflowRunId),
    };
  }

  private loadLatestCheckpoint(workflowRunId: WorkflowRunId): Checkpoint | null {
    const row = this.database.prepare(`
      SELECT workflow_run_id, checkpoint_id, version, state_revision, checkpoint_json
      FROM workflow_checkpoints
      WHERE workflow_run_id = ?
      ORDER BY version DESC LIMIT 1
    `).get(workflowRunId);
    if (!row) return null;
    const checkpoint = parseStoredJson(
      readString(row, "checkpoint_json"),
      CheckpointSchema,
      "workflow checkpoint",
    );
    if (checkpoint.workflowRunId !== workflowRunId ||
      checkpoint.workflowRunId !== readString(row, "workflow_run_id") ||
      checkpoint.id !== readString(row, "checkpoint_id") ||
      checkpoint.version !== readInteger(row, "version") ||
      checkpoint.stateRevision !== readInteger(row, "state_revision")) {
      throw new CorruptWorkflowStoreDataError(
        "workflow checkpoint",
        "JSON identity, version, or state revision does not match its database row",
      );
    }
    const run = this.getRunRow(workflowRunId);
    if (checkpoint.workflowId !== readString(run, "workflow_id") ||
      checkpoint.state.workflowRunId !== workflowRunId ||
      checkpoint.state.workflowId !== checkpoint.workflowId ||
      checkpoint.stateRevision > readInteger(run, "revision")) {
      throw new CorruptWorkflowStoreDataError(
        "workflow checkpoint",
        "checkpoint identity or revision does not match its workflow run",
      );
    }
    return checkpoint;
  }

  private insertEvents(events: readonly WorkflowEvent[]): void {
    const insert = this.database.prepare(`
      INSERT INTO workflow_events (
        workflow_run_id, sequence, event_id, event_type, timestamp, event_json
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const event of events) {
      try {
        insert.run(
          event.workflowRunId,
          event.sequence,
          event.eventId,
          event.type,
          event.timestamp,
          serializeJson(event, "workflow event"),
        );
      } catch (error) {
        if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
          throw new DuplicateEventError(event.workflowRunId, event.eventId);
        }
        throw error;
      }
    }
  }

  private insertCheckpoint(checkpoint: Checkpoint): void {
    this.validateNextCheckpointVersion(checkpoint);
    this.database.prepare(`
      INSERT INTO workflow_checkpoints (
        workflow_run_id, version, checkpoint_id, state_revision, created_at, checkpoint_json
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      checkpoint.workflowRunId,
      checkpoint.version,
      checkpoint.id,
      checkpoint.stateRevision,
      checkpoint.createdAt,
      serializeJson(checkpoint, "workflow checkpoint"),
    );
  }

  private validateNextCheckpointVersion(checkpoint: Checkpoint): void {
    const latest = this.database.prepare(`
      SELECT MAX(version) AS latest_version
      FROM workflow_checkpoints WHERE workflow_run_id = ?
    `).get(checkpoint.workflowRunId);
    const latestVersion = latest?.latest_version;
    const expectedVersion = typeof latestVersion === "number"
      ? latestVersion + 1
      : 1;
    if (checkpoint.version !== expectedVersion) {
      throw new InvalidPersistenceInputError(
        `Checkpoint version must be ${expectedVersion} for workflow run "${checkpoint.workflowRunId}"`,
      );
    }
  }

  private validateCheckpointIdentity(checkpoint: Checkpoint, run: SqlRow): void {
    if (checkpoint.workflowId !== readString(run, "workflow_id") ||
      checkpoint.state.workflowRunId !== checkpoint.workflowRunId ||
      checkpoint.state.workflowId !== checkpoint.workflowId) {
      throw new TransactionValidationError(
        checkpoint.workflowRunId,
        "Checkpoint workflow identity does not match the stored workflow",
      );
    }
  }
}
