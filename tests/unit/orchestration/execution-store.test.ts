import { describe, expect, it } from "vitest";
import {
  AgentExecutionSchema,
  type AgentExecution,
} from "../../../src/orchestration/execution/execution-contracts";
import { InMemoryExecutionStore } from "../../../src/orchestration/persistence/in-memory-execution-store";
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

describe("InMemoryExecutionStore", () => {
  it("creates and retrieves validated executions at revision 1", () => {
    const store = new InMemoryExecutionStore();
    const created = store.createExecution(makeExecution());

    expect(created.revision).toBe(1);
    expect(store.getExecution("execution-1")).toEqual(created);
  });

  it("rejects duplicate IDs and missing execution lookups", () => {
    const store = new InMemoryExecutionStore();
    store.createExecution(makeExecution());

    expect(() => store.createExecution(makeExecution())).toThrow(DuplicateExecutionError);
    expect(() => store.getExecution("missing")).toThrow(ExecutionNotFoundError);
  });

  it("increments revision exactly once and rejects stale revisions", () => {
    const store = new InMemoryExecutionStore();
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
  });

  it("filters executions by workflow and agent", () => {
    const store = new InMemoryExecutionStore();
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
  });

  it("lists only pending, running, and failed executions as recoverable", () => {
    const store = new InMemoryExecutionStore();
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
  });

  it("returns defensive copies and preserves stored nested payloads", () => {
    const store = new InMemoryExecutionStore();
    const input = { nested: { value: "before" } };
    const created = store.createExecution(makeExecution({ input }));
    input.nested.value = "external mutation";
    (created.execution.input as { nested: { value: string } }).nested.value = "returned mutation";

    expect((store.getExecution("execution-1").execution.input as {
      nested: { value: string };
    }).nested.value).toBe("before");
  });

  it("rejects missing, self, and cross-workflow parents", () => {
    const store = new InMemoryExecutionStore();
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
  });

  it("rejects circular ancestry", () => {
    const store = new InMemoryExecutionStore();
    store.createExecution(makeExecution({
      executionId: "root",
      stepId: "root-step",
    }));
    store.createExecution(makeExecution({
      executionId: "child",
      stepId: "child-step",
      parentExecutionId: "root",
    }));

    const records = store as unknown as {
      records: Map<string, { execution: AgentExecution; revision: number }>;
    };
    const root = records.records.get("root");
    if (!root) throw new Error("Expected root execution in test fixture");
    records.records.set("root", {
      ...root,
      execution: { ...root.execution, parentExecutionId: "child" },
    });

    expect(() => store.createExecution(makeExecution({
      executionId: "leaf",
      stepId: "leaf-step",
      parentExecutionId: "child",
    }))).toThrow(InvalidExecutionLineageError);
  });

  it("rejects duplicate workflow-step attempt combinations", () => {
    const store = new InMemoryExecutionStore();
    store.createExecution(makeExecution());
    expect(() => store.createExecution(makeExecution({
      executionId: "duplicate-attempt",
    }))).toThrow(DuplicateStepAttemptError);
  });

  it("accepts valid retries and rejects non-failed or non-latest retry parents", () => {
    const store = new InMemoryExecutionStore();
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

    const nonFailedStore = new InMemoryExecutionStore();
    const successful = nonFailedStore.createExecution(makeExecution());
    nonFailedStore.updateExecution({
      executionId: successful.execution.executionId,
      expectedRevision: successful.revision,
      execution: AgentExecutionSchema.parse({
        ...successful.execution,
        status: "succeeded",
        startedAt: "2026-12-21T10:00:00Z",
        completedAt: "2026-12-21T10:00:01Z",
        output: "done",
      }),
    });
    expect(() => nonFailedStore.createExecution(makeExecution({
      executionId: "invalid-retry",
      attempt: 2,
      isRetry: true,
      parentExecutionId: "execution-1",
    }))).toThrow(InvalidExecutionRetryError);

    expect(() => store.createExecution(makeExecution({
      executionId: "wrong-attempt",
      attempt: 3,
      isRetry: true,
      parentExecutionId: "retry-execution",
    }))).toThrow(InvalidExecutionRetryError);
  });

  it("rejects invalid execution records", () => {
    const store = new InMemoryExecutionStore();
    const invalidAttempt = {
      ...makeExecution(),
      attempt: 0,
    } as unknown as AgentExecution;
    expect(() => store.createExecution(invalidAttempt))
      .toThrow(InvalidExecutionRecordError);
    const invalidStatus = {
      ...makeExecution({ executionId: "invalid-status" }),
      status: "succeeded",
    } as unknown as AgentExecution;
    expect(() => store.createExecution(invalidStatus))
      .toThrow(InvalidExecutionRecordError);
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
      const store = new InMemoryExecutionStore();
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
    });
  }
});
