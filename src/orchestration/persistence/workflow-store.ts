import type {
  Checkpoint,
  WorkflowDefinition,
  WorkflowRunId,
  WorkflowState,
} from "../contracts/workflow";
import type { WorkflowEvent } from "../contracts/events";

/** Revisioned workflow state used for optimistic concurrency. */
export interface PersistedWorkflowState {
  state: WorkflowState;
  revision: number;
}

export interface WorkflowRunRecord extends PersistedWorkflowState {
  definition: WorkflowDefinition;
  createdAt: string;
  updatedAt: string;
  latestCheckpoint: Checkpoint | null;
}

export interface CreateWorkflowRunInput {
  workflowRunId: WorkflowRunId;
  definition: WorkflowDefinition;
  state: WorkflowState;
}

export interface UpdateWorkflowStateInput {
  workflowRunId: WorkflowRunId;
  expectedRevision: number;
  state: WorkflowState;
}

export interface AppendLifecycleEventsInput {
  workflowRunId: WorkflowRunId;
  expectedNextSequence: number;
  events: readonly WorkflowEvent[];
}

export interface SaveCheckpointInput {
  checkpoint: Checkpoint;
  expectedRevision: number;
}

export interface WorkflowStoreTransaction {
  workflowRunId: WorkflowRunId;
  expectedRevision: number;
  expectedNextSequence: number;
  state: WorkflowState;
  events: readonly WorkflowEvent[];
  checkpoint?: Checkpoint;
}

export interface WorkflowStoreTransactionResult {
  state: PersistedWorkflowState;
  events: readonly WorkflowEvent[];
  checkpoint?: Checkpoint;
}

/** Base class for persistence-independent domain failures. */
export class WorkflowStoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WorkflowStoreError";
    this.code = code;
  }
}

export class WorkflowRunNotFoundError extends WorkflowStoreError {
  readonly workflowRunId: WorkflowRunId;

  constructor(workflowRunId: WorkflowRunId) {
    super("WORKFLOW_RUN_NOT_FOUND", `Workflow run "${workflowRunId}" was not found`);
    this.name = "WorkflowRunNotFoundError";
    this.workflowRunId = workflowRunId;
  }
}

export class WorkflowRunAlreadyExistsError extends WorkflowStoreError {
  readonly workflowRunId: WorkflowRunId;

  constructor(workflowRunId: WorkflowRunId) {
    super("WORKFLOW_RUN_ALREADY_EXISTS", `Workflow run "${workflowRunId}" already exists`);
    this.name = "WorkflowRunAlreadyExistsError";
    this.workflowRunId = workflowRunId;
  }
}

export class WorkflowRevisionConflictError extends WorkflowStoreError {
  readonly workflowRunId: WorkflowRunId;
  readonly expectedRevision: number;
  readonly actualRevision: number;

  constructor(
    workflowRunId: WorkflowRunId,
    expectedRevision: number,
    actualRevision: number,
  ) {
    super(
      "WORKFLOW_REVISION_CONFLICT",
      `Workflow run "${workflowRunId}" revision conflict: expected ${expectedRevision}, found ${actualRevision}`,
    );
    this.name = "WorkflowRevisionConflictError";
    this.workflowRunId = workflowRunId;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export class DuplicateLifecycleEventError extends WorkflowStoreError {
  readonly workflowRunId: WorkflowRunId;
  readonly duplicateEventId?: string;
  readonly duplicateSequence?: number;

  constructor(
    workflowRunId: WorkflowRunId,
    duplicateEventId?: string,
    duplicateSequence?: number,
  ) {
    const duplicateDescription = duplicateEventId
      ? `event ID "${duplicateEventId}"`
      : `sequence number ${String(duplicateSequence)}`;
    super(
      "DUPLICATE_LIFECYCLE_EVENT",
      `Duplicate lifecycle ${duplicateDescription} in workflow run "${workflowRunId}"`,
    );
    this.name = "DuplicateLifecycleEventError";
    this.workflowRunId = workflowRunId;
    this.duplicateEventId = duplicateEventId;
    this.duplicateSequence = duplicateSequence;
  }
}

export class InvalidPersistenceInputError extends WorkflowStoreError {
  readonly reason: string;

  constructor(reason: string) {
    super("INVALID_PERSISTENCE_INPUT", reason);
    this.name = "InvalidPersistenceInputError";
    this.reason = reason;
  }
}

export class InvalidEventSequenceError extends WorkflowStoreError {
    readonly workflowRunId: WorkflowRunId;
    readonly expectedSequence: number;
    readonly actualSequence: number;

    constructor(
      workflowRunId: WorkflowRunId,
      expectedSequence: number,
      actualSequence: number,
    ) {
      super(
        "INVALID_EVENT_SEQUENCE",
        `Invalid event sequence in workflow run "${workflowRunId}": expected ${expectedSequence}, found ${actualSequence}`,
      );
      this.name = "InvalidEventSequenceError";
      this.workflowRunId = workflowRunId;
      this.expectedSequence = expectedSequence;
      this.actualSequence = actualSequence;
    }
}

export class DuplicateEventError extends WorkflowStoreError {
    readonly workflowRunId: WorkflowRunId;
    readonly duplicateEventId: string;

    constructor(workflowRunId: WorkflowRunId, duplicateEventId: string) {
      super(
        "DUPLICATE_EVENT",
        `Duplicate event ID "${duplicateEventId}" in workflow run "${workflowRunId}"`,
      );
      this.name = "DuplicateEventError";
      this.workflowRunId = workflowRunId;
      this.duplicateEventId = duplicateEventId;
    }
}

export class WorkflowRunMismatchError extends WorkflowStoreError {
    readonly workflowRunId: WorkflowRunId;
    readonly mismatchedRunId: WorkflowRunId;

    constructor(workflowRunId: WorkflowRunId, mismatchedRunId: WorkflowRunId) {
      super(
        "WORKFLOW_RUN_MISMATCH",
        `Expected workflow run "${workflowRunId}", found "${mismatchedRunId}"`,
      );
      this.name = "WorkflowRunMismatchError";
      this.workflowRunId = workflowRunId;
      this.mismatchedRunId = mismatchedRunId;
    }
}

export class CheckpointRevisionMismatchError extends WorkflowStoreError {
    readonly workflowRunId: WorkflowRunId;
    readonly expectedRevision: number;
    readonly checkpointRevision: number;

    constructor(
      workflowRunId: WorkflowRunId,
      expectedRevision: number,
      checkpointRevision: number,
    ) {
      super(
        "CHECKPOINT_REVISION_MISMATCH",
        `Checkpoint revision mismatch in workflow run "${workflowRunId}": expected ${expectedRevision}, found ${checkpointRevision}`,
      );
      this.name = "CheckpointRevisionMismatchError";
      this.workflowRunId = workflowRunId;
      this.expectedRevision = expectedRevision;
      this.checkpointRevision = checkpointRevision;
    }
}

export class TransactionValidationError extends WorkflowStoreError {
    readonly workflowRunId: WorkflowRunId;
    readonly reason: string;

    constructor(workflowRunId: WorkflowRunId, reason: string) {
      super(
        "TRANSACTION_VALIDATION_ERROR",
        `Transaction validation failed for workflow run "${workflowRunId}": ${reason}`,
      );
      this.name = "TransactionValidationError";
      this.workflowRunId = workflowRunId;
      this.reason = reason;
    }
}

/**
 * Synchronous persistence contract; implementations must provide atomic behavior.
 * Implementations must not wrap synchronous storage operations in Promises.
 */
export interface WorkflowStore {
  /** Creates a run at revision 1 and rejects duplicate run IDs. */
  createWorkflowRun(input: CreateWorkflowRunInput): WorkflowRunRecord;

  getWorkflowState(workflowRunId: WorkflowRunId): WorkflowRunRecord;

  /** Mutates workflow state and, on success, increments revision by exactly 1. */
  updateWorkflowState(input: UpdateWorkflowStateInput): PersistedWorkflowState;

  /**
   * Appends a contiguous event batch.
   * Event-only appends do not increment workflow revision.
   */
  appendLifecycleEvents(input: AppendLifecycleEventsInput): readonly WorkflowEvent[];

  getLifecycleEvents(
    workflowRunId: WorkflowRunId,
    afterSequence: number,
  ): readonly WorkflowEvent[];

  /**
   * Saves a checkpoint without changing workflow revision.
   * checkpoint.stateRevision must equal expectedRevision.
   */
  saveCheckpoint(input: SaveCheckpointInput): Checkpoint;

  getLatestCheckpoint(workflowRunId: WorkflowRunId): Checkpoint | null;

  /**
   * Returns running, failed and awaiting_approval runs.
   * Pending, completed and cancelled runs are excluded.
   * Records include the current revision and latest checkpoint.
   */
  listRecoverableWorkflows(): readonly WorkflowRunRecord[];

  /**
   * Atomic transaction: state mutation, events and optional checkpoint commit together.
   * On validation or revision failure, no state, event or checkpoint change persists.
   * A successful transaction increments revision by exactly 1.
   */
  executeTransaction(
    transaction: WorkflowStoreTransaction,
  ): WorkflowStoreTransactionResult;
}

/** Validate an event batch without implementation-specific storage types. */
export function validateEventBatch(
  workflowRunId: WorkflowRunId,
  expectedNextSequence: number,
  events: readonly WorkflowEvent[],
  existingEventIds: readonly string[] = [],
  existingSequences: readonly number[] = [],
): void {
  const actualNextSequence = existingSequences.length === 0
    ? 1
    : Math.max(...existingSequences) + 1;
  if (expectedNextSequence !== actualNextSequence) {
    throw new InvalidEventSequenceError(
      workflowRunId,
      actualNextSequence,
      expectedNextSequence,
    );
  }

  const knownIds = new Set(existingEventIds);
  const knownSequences = new Set(existingSequences);

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event.workflowRunId !== workflowRunId) {
      throw new WorkflowRunMismatchError(workflowRunId, event.workflowRunId);
    }

    const expectedSequence = expectedNextSequence + index;
    if (knownIds.has(event.eventId)) {
      throw new DuplicateEventError(workflowRunId, event.eventId);
    }
    if (knownSequences.has(event.sequence)) {
      throw new DuplicateLifecycleEventError(
        workflowRunId,
        undefined,
        event.sequence,
      );
    }
    if (event.sequence !== expectedSequence) {
      throw new InvalidEventSequenceError(
        workflowRunId,
        expectedSequence,
        event.sequence,
      );
    }

    knownIds.add(event.eventId);
    knownSequences.add(event.sequence);
  }
}

/** Validate transaction identity and revision inputs before an implementation commits. */
export function validateWorkflowStoreTransaction(
  transaction: WorkflowStoreTransaction,
  existingEventIds: readonly string[] = [],
  existingSequences: readonly number[] = [],
  actualRevision?: number,
): void {
  if (transaction.state.workflowRunId !== transaction.workflowRunId) {
    throw new WorkflowRunMismatchError(
      transaction.workflowRunId,
      transaction.state.workflowRunId,
    );
  }

  if (actualRevision !== undefined &&
    actualRevision !== transaction.expectedRevision) {
    throw new WorkflowRevisionConflictError(
      transaction.workflowRunId,
      transaction.expectedRevision,
      actualRevision,
    );
  }

  try {
    validateEventBatch(
      transaction.workflowRunId,
      transaction.expectedNextSequence,
      transaction.events,
      existingEventIds,
      existingSequences,
    );
  } catch (error) {
    if (error instanceof WorkflowStoreError) {
      throw new TransactionValidationError(
        transaction.workflowRunId,
        error.message,
      );
    }
    throw error;
  }

  if (transaction.checkpoint) {
    if (transaction.checkpoint.workflowRunId !== transaction.workflowRunId) {
      throw new TransactionValidationError(
        transaction.workflowRunId,
        `Checkpoint workflow run "${transaction.checkpoint.workflowRunId}" does not match transaction workflow run`,
      );
    }
    if (transaction.checkpoint.state.workflowRunId !== transaction.workflowRunId ||
      transaction.checkpoint.state.workflowId !== transaction.state.workflowId) {
      throw new TransactionValidationError(
        transaction.workflowRunId,
        "Checkpoint state identity does not match transaction state",
      );
    }

    const intendedRevision = transaction.expectedRevision + 1;
    if (transaction.checkpoint.stateRevision !== intendedRevision) {
      throw new CheckpointRevisionMismatchError(
        transaction.workflowRunId,
        intendedRevision,
        transaction.checkpoint.stateRevision,
      );
    }
  }
}
