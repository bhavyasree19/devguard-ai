import { describe, expect, it } from "vitest";
import { WorkflowEventSchema, type WorkflowEvent } from "../../../src/orchestration/contracts/events";
import {
  CheckpointSchema,
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  type Checkpoint,
  type WorkflowRunId,
  type WorkflowState,
  type WorkflowStatus,
} from "../../../src/orchestration/contracts/workflow";
import {
  CheckpointRevisionMismatchError,
  DuplicateEventError,
  DuplicateLifecycleEventError,
  InvalidEventSequenceError,
  TransactionValidationError,
  WorkflowRevisionConflictError,
  WorkflowRunAlreadyExistsError,
  WorkflowRunMismatchError,
  WorkflowRunNotFoundError,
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
} from "../../../src/orchestration/persistence/workflow-store";

const definition = WorkflowDefinitionSchema.parse({
  id: "delivery",
  name: "Delivery",
  version: "1.0.0",
  steps: [
    { id: "analyze", name: "Analyze", agentId: "analyst", dependencies: [] },
  ],
});

function makeState(status: WorkflowStatus = "pending"): WorkflowState {
  return WorkflowStateSchema.parse({
    workflowId: "delivery",
    workflowRunId: "run-1",
    status,
    currentStepId: null,
    nextStepId: status === "pending" ? "analyze" : null,
    completedStepIds: [],
    stepStates: [
      { stepId: "analyze", status: "pending", attemptCount: 0 },
    ],
    pendingApprovalId: status === "awaiting_approval" ? "approval-1" : null,
    startedAt: "2026-12-21T10:00:00Z",
    updatedAt: "2026-12-21T10:00:00Z",
    completedAt: status === "completed" || status === "cancelled" || status === "failed"
      ? "2026-12-21T10:00:02Z"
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

class InMemoryWorkflowStore implements WorkflowStore {
  private readonly runs = new Map<WorkflowRunId, WorkflowRunRecord>();
  private readonly events = new Map<WorkflowRunId, WorkflowEvent[]>();
  private readonly checkpoints = new Map<WorkflowRunId, Checkpoint[]>();

  createWorkflowRun(input: CreateWorkflowRunInput): WorkflowRunRecord {
    if (this.runs.has(input.workflowRunId)) {
      throw new WorkflowRunAlreadyExistsError(input.workflowRunId);
    }
    if (input.state.workflowRunId !== input.workflowRunId) {
      throw new WorkflowRunMismatchError(input.workflowRunId, input.state.workflowRunId);
    }

    const record: WorkflowRunRecord = {
      definition: input.definition,
      state: input.state,
      revision: 1,
      createdAt: input.state.startedAt,
      updatedAt: input.state.updatedAt,
      latestCheckpoint: null,
    };
    this.runs.set(input.workflowRunId, record);
    this.events.set(input.workflowRunId, []);
    this.checkpoints.set(input.workflowRunId, []);
    return record;
  }

  getWorkflowState(workflowRunId: WorkflowRunId): WorkflowRunRecord {
    const record = this.runs.get(workflowRunId);
    if (!record) throw new WorkflowRunNotFoundError(workflowRunId);
    return record;
  }

  updateWorkflowState(input: UpdateWorkflowStateInput): PersistedWorkflowState {
    const record = this.requireRun(input.workflowRunId);
    if (record.revision !== input.expectedRevision) {
      throw new WorkflowRevisionConflictError(
        input.workflowRunId,
        input.expectedRevision,
        record.revision,
      );
    }
    if (input.state.workflowRunId !== input.workflowRunId) {
      throw new WorkflowRunMismatchError(input.workflowRunId, input.state.workflowRunId);
    }

    const nextRevision = record.revision + 1;
    const updated: WorkflowRunRecord = {
      ...record,
      state: input.state,
      revision: nextRevision,
      updatedAt: input.state.updatedAt,
    };
    this.runs.set(input.workflowRunId, updated);
    return { state: updated.state, revision: nextRevision };
  }

  appendLifecycleEvents(input: AppendLifecycleEventsInput): readonly WorkflowEvent[] {
    this.requireRun(input.workflowRunId);
    const existing = this.events.get(input.workflowRunId) ?? [];
    validateEventBatch(
      input.workflowRunId,
      input.expectedNextSequence,
      input.events,
      existing.map((event) => event.eventId),
      existing.map((event) => event.sequence),
    );
    const appended = [...existing, ...input.events];
    this.events.set(input.workflowRunId, appended);
    return input.events;
  }

  getLifecycleEvents(
    workflowRunId: WorkflowRunId,
    afterSequence: number,
  ): readonly WorkflowEvent[] {
    this.requireRun(workflowRunId);
    return (this.events.get(workflowRunId) ?? []).filter(
      (event) => event.sequence > afterSequence,
    );
  }

  saveCheckpoint(input: SaveCheckpointInput): Checkpoint {
    const record = this.requireRun(input.checkpoint.workflowRunId);
    if (record.revision !== input.expectedRevision) {
      throw new WorkflowRevisionConflictError(
        input.checkpoint.workflowRunId,
        input.expectedRevision,
        record.revision,
      );
    }
    if (input.checkpoint.stateRevision !== input.expectedRevision) {
      throw new CheckpointRevisionMismatchError(
        input.checkpoint.workflowRunId,
        input.expectedRevision,
        input.checkpoint.stateRevision,
      );
    }

    const checkpointList = this.checkpoints.get(input.checkpoint.workflowRunId) ?? [];
    this.checkpoints.set(
      input.checkpoint.workflowRunId,
      [...checkpointList, input.checkpoint],
    );
    this.runs.set(input.checkpoint.workflowRunId, {
      ...record,
      latestCheckpoint: input.checkpoint,
    });
    return input.checkpoint;
  }

  getLatestCheckpoint(workflowRunId: WorkflowRunId): Checkpoint | null {
    return this.requireRun(workflowRunId).latestCheckpoint;
  }

  listRecoverableWorkflows(): readonly WorkflowRunRecord[] {
    return Array.from(this.runs.values()).filter((record) =>
      record.state.status === "running" ||
      record.state.status === "failed" ||
      record.state.status === "awaiting_approval");
  }

  executeTransaction(
    transaction: WorkflowStoreTransaction,
  ): WorkflowStoreTransactionResult {
    const record = this.requireRun(transaction.workflowRunId);
    const existingEvents = this.events.get(transaction.workflowRunId) ?? [];

    validateWorkflowStoreTransaction(
      transaction,
      existingEvents.map((event) => event.eventId),
      existingEvents.map((event) => event.sequence),
      record.revision,
    );

    if (transaction.checkpoint &&
      JSON.stringify(transaction.checkpoint.state) !== JSON.stringify(transaction.state)) {
      throw new TransactionValidationError(
        transaction.workflowRunId,
        "Checkpoint state does not match transaction state",
      );
    }

    const nextRevision = record.revision + 1;
    const updatedRecord: WorkflowRunRecord = {
      ...record,
      state: transaction.state,
      revision: nextRevision,
      updatedAt: transaction.state.updatedAt,
      latestCheckpoint: transaction.checkpoint ?? record.latestCheckpoint,
    };

    this.runs.set(transaction.workflowRunId, updatedRecord);
    this.events.set(
      transaction.workflowRunId,
      [...existingEvents, ...transaction.events],
    );
    if (transaction.checkpoint) {
      this.checkpoints.set(
        transaction.workflowRunId,
        [...(this.checkpoints.get(transaction.workflowRunId) ?? []), transaction.checkpoint],
      );
    }

    return {
      state: { state: transaction.state, revision: nextRevision },
      events: transaction.events,
      checkpoint: transaction.checkpoint,
    };
  }

  private requireRun(workflowRunId: WorkflowRunId): WorkflowRunRecord {
    const record = this.runs.get(workflowRunId);
    if (!record) throw new WorkflowRunNotFoundError(workflowRunId);
    return record;
  }
}

describe("workflow store persistence contract", () => {
  it("creates runs at revision 1", () => {
    const store = new InMemoryWorkflowStore();
    const created = store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    expect(created.revision).toBe(1);
  });

  it("increments revisions exactly once and rejects stale revisions", () => {
    const store = new InMemoryWorkflowStore();
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });

    const updated = store.updateWorkflowState({
      workflowRunId: "run-1",
      expectedRevision: 1,
      state: makeState("running"),
    });
    expect(updated.revision).toBe(2);

    expect(() => store.updateWorkflowState({
      workflowRunId: "run-1",
      expectedRevision: 1,
      state: makeState("failed"),
    })).toThrow(WorkflowRevisionConflictError);
  });

  it("does not increment revision for event-only appends", () => {
    const store = new InMemoryWorkflowStore();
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
    expect(store.getWorkflowState("run-1").revision).toBe(1);
  });

  it("rejects duplicate event IDs and duplicate sequences", () => {
    const store = new InMemoryWorkflowStore();
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });

    store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 1,
      events: [makeEvent(1, "same")],
    });

    expect(() => store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 2,
      events: [makeEvent(2, "same")],
    })).toThrow(DuplicateEventError);

    expect(() => store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 2,
      events: [makeEvent(3, "other")],
    })).toThrow(InvalidEventSequenceError);

    expect(() => store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 3,
      events: [makeEvent(3, "later")],
    })).toThrow(InvalidEventSequenceError);

    expect(() => validateEventBatch("run-1", 2, [makeEvent(2), makeEvent(2, "other")], ["different"], [1]))
      .toThrow(DuplicateLifecycleEventError);
  });

  it("rejects sequence gaps and mismatched workflow IDs", () => {
    const store = new InMemoryWorkflowStore();
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });

    expect(() => store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 1,
      events: [makeEvent(3)],
    })).toThrow(InvalidEventSequenceError);

    expect(() => store.appendLifecycleEvents({
      workflowRunId: "run-1",
      expectedNextSequence: 1,
      events: [makeEvent(1, "event-1", "run-2")],
    })).toThrow(WorkflowRunMismatchError);
  });

  it("scopes event sequences per workflow run", () => {
    expect(() => validateEventBatch("run-1", 1, [makeEvent(1)], [], []))
      .not.toThrow();
    expect(() => validateEventBatch("run-2", 1, [makeEvent(1, "event-2", "run-2")], [], []))
      .not.toThrow();
  });

  it("rejects checkpoint revision mismatch", () => {
    const store = new InMemoryWorkflowStore();
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });

    const checkpoint = CheckpointSchema.parse({
      id: "checkpoint-1",
      workflowId: "delivery",
      workflowRunId: "run-1",
      version: 1,
      stateRevision: 2,
      state: makeState(),
      createdAt: "2026-12-21T10:00:01Z",
    });

    expect(() => store.saveCheckpoint({
      checkpoint,
      expectedRevision: 1,
    })).toThrow(CheckpointRevisionMismatchError);
  });

  it("rolls back transaction changes on validation failure", () => {
    const store = new InMemoryWorkflowStore();
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });

    expect(() => store.executeTransaction({
      workflowRunId: "run-1",
      expectedRevision: 1,
      expectedNextSequence: 1,
      state: makeState("running"),
      events: [makeEvent(1, "event-1", "run-2")],
    })).toThrow(TransactionValidationError);

    expect(store.getWorkflowState("run-1").revision).toBe(1);
    expect(store.getLifecycleEvents("run-1", 0)).toEqual([]);
  });

  it("commits transaction state, events and checkpoint atomically", () => {
    const store = new InMemoryWorkflowStore();
    store.createWorkflowRun({
      workflowRunId: "run-1",
      definition,
      state: makeState(),
    });
    const runningState = makeState("running");
    const checkpoint = CheckpointSchema.parse({
      id: "checkpoint-1",
      workflowId: "delivery",
      workflowRunId: "run-1",
      version: 1,
      stateRevision: 2,
      state: runningState,
      createdAt: "2026-12-21T10:00:01Z",
    });

    const result = store.executeTransaction({
      workflowRunId: "run-1",
      expectedRevision: 1,
      expectedNextSequence: 1,
      state: runningState,
      events: [makeEvent(1)],
      checkpoint,
    });

    expect(result.state.revision).toBe(2);
    expect(store.getLifecycleEvents("run-1", 0)).toHaveLength(1);
    expect(store.getLatestCheckpoint("run-1")?.stateRevision).toBe(2);
  });

  it("only lists running, failed and approval-pending workflows as recoverable", () => {
    const store = new InMemoryWorkflowStore();
    for (const [runId, status] of [
      ["run-pending", "pending"],
      ["run-running", "running"],
      ["run-failed", "failed"],
      ["run-approved", "awaiting_approval"],
      ["run-complete", "completed"],
      ["run-cancelled", "cancelled"],
    ] as const) {
      store.createWorkflowRun({
        workflowRunId: runId,
        definition,
        state: {
          ...makeState(status),
          workflowRunId: runId,
          stepStates: [{ stepId: "analyze", status: "pending", attemptCount: 0 }],
        },
      });
    }

    const recoverable = store.listRecoverableWorkflows();
    expect(recoverable.map((record) => record.state.workflowRunId).sort()).toEqual([
      "run-approved",
      "run-failed",
      "run-running",
    ]);
  });

  it("detects mismatched transaction state, event and checkpoint identities", () => {
    const mismatchedState = { ...makeState(), workflowRunId: "run-2" };
    expect(() => validateWorkflowStoreTransaction({
      workflowRunId: "run-1",
      expectedRevision: 1,
      expectedNextSequence: 1,
      state: mismatchedState,
      events: [],
    })).toThrow(WorkflowRunMismatchError);

    expect(() => validateWorkflowStoreTransaction({
      workflowRunId: "run-1",
      expectedRevision: 1,
      expectedNextSequence: 1,
      state: makeState(),
      events: [makeEvent(2)],
    })).toThrow(TransactionValidationError);
  });
});
