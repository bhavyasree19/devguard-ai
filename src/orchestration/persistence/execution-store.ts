import type { ZodIssue } from "zod";
import type {
  AgentExecution,
} from "../execution/execution-contracts";

/** Base class for execution persistence and integrity failures. */
export class ExecutionStoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ExecutionStoreError";
    this.code = code;
  }
}

export class ExecutionNotFoundError extends ExecutionStoreError {
  readonly executionId: string;

  constructor(executionId: string) {
    super("EXECUTION_NOT_FOUND", `Execution "${executionId}" was not found`);
    this.name = "ExecutionNotFoundError";
    this.executionId = executionId;
  }
}

export class ExecutionAlreadyExistsError extends ExecutionStoreError {
  readonly executionId: string;

  constructor(executionId: string) {
    super("EXECUTION_ALREADY_EXISTS", `Execution "${executionId}" already exists`);
    this.name = "ExecutionAlreadyExistsError";
    this.executionId = executionId;
  }
}

/** Compatibility name used by AgentExecutionManager callers. */
export class DuplicateExecutionError extends ExecutionAlreadyExistsError {
  constructor(executionId: string) {
    super(executionId);
    this.name = "DuplicateExecutionError";
  }
}

export class ExecutionRevisionConflictError extends ExecutionStoreError {
  readonly executionId: string;
  readonly expectedRevision: number;
  readonly actualRevision: number;

  constructor(executionId: string, expectedRevision: number, actualRevision: number) {
    super(
      "EXECUTION_REVISION_CONFLICT",
      `Execution "${executionId}" revision conflict: expected ${expectedRevision}, found ${actualRevision}`,
    );
    this.name = "ExecutionRevisionConflictError";
    this.executionId = executionId;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export class ExecutionStoreIntegrityError extends ExecutionStoreError {
  readonly reason: string;

  constructor(reason: string) {
    super("EXECUTION_STORE_INTEGRITY_ERROR", reason);
    this.name = "ExecutionStoreIntegrityError";
    this.reason = reason;
  }
}

export class InvalidExecutionRecordError extends ExecutionStoreIntegrityError {
  readonly issues: readonly ZodIssue[];

  constructor(message: string, issues: readonly ZodIssue[] = []) {
    super(message);
    this.name = "InvalidExecutionRecordError";
    this.issues = [...issues];
  }
}

export class ExecutionParentNotFoundError extends ExecutionStoreIntegrityError {
  readonly executionId: string;
  readonly parentExecutionId: string;

  constructor(executionId: string, parentExecutionId: string) {
    super(`Parent execution "${parentExecutionId}" for "${executionId}" was not found`);
    this.name = "ExecutionParentNotFoundError";
    this.executionId = executionId;
    this.parentExecutionId = parentExecutionId;
  }
}

export class InvalidExecutionLineageError extends ExecutionStoreIntegrityError {
  readonly executionId: string;
  readonly parentExecutionId: string;

  constructor(executionId: string, parentExecutionId: string, reason: string) {
    super(`Invalid parent lineage for execution "${executionId}": ${reason}`);
    this.name = "InvalidExecutionLineageError";
    this.executionId = executionId;
    this.parentExecutionId = parentExecutionId;
  }
}

export class DuplicateStepAttemptError extends ExecutionStoreIntegrityError {
  readonly workflowRunId: string;
  readonly stepId: string;
  readonly attempt: number;

  constructor(workflowRunId: string, stepId: string, attempt: number) {
    super(
      `Attempt ${attempt} already exists for step "${stepId}" in workflow run "${workflowRunId}"`,
    );
    this.name = "DuplicateStepAttemptError";
    this.workflowRunId = workflowRunId;
    this.stepId = stepId;
    this.attempt = attempt;
  }
}

export class InvalidExecutionRetryError extends ExecutionStoreIntegrityError {
  readonly workflowRunId: string;
  readonly stepId: string;
  readonly attempt: number;

  constructor(
    workflowRunId: string,
    stepId: string,
    attempt: number,
    reason: string,
  ) {
    super(
      `Invalid retry attempt ${attempt} for step "${stepId}" in workflow run "${workflowRunId}": ${reason}`,
    );
    this.name = "InvalidExecutionRetryError";
    this.workflowRunId = workflowRunId;
    this.stepId = stepId;
    this.attempt = attempt;
  }
}

/** One validated execution plus its persistence-only optimistic revision. */
export interface StoredExecution {
  execution: AgentExecution;
  revision: number;
}

export interface UpdateExecutionInput {
  executionId: string;
  expectedRevision: number;
  execution: AgentExecution;
}

/**
 * Synchronous persistence boundary for execution records.
 * Implementations return defensive copies and enforce revision and identity integrity.
 */
export interface ExecutionStore {
  createExecution(execution: AgentExecution): StoredExecution;

  getExecution(executionId: string): StoredExecution;

  listExecutionsByWorkflow(workflowRunId: string): readonly StoredExecution[];

  listExecutionsByAgent(agentId: string): readonly StoredExecution[];

  updateExecution(input: UpdateExecutionInput): StoredExecution;

  /**
   * Returns pending, running, and failed executions without changing their status.
   * Lease-based crash recovery for stale running records is deferred.
   */
  listRecoverableExecutions(): readonly StoredExecution[];
}
