import { describe, expect, it } from "vitest";
import {
  AgentExecutionManager,
  DuplicateExecutionError,
  DuplicateStepAttemptError,
  ExecutionNotFoundError,
  ExecutionParentNotFoundError,
  ExecutionRevisionConflictError,
  InvalidExecutionLineageError,
  InvalidExecutionRecordError,
  InvalidExecutionRetryError,
  InvalidExecutionTransitionError,
} from "../../../src/orchestration/agent-execution-manager";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import { InMemoryExecutionStore } from "../../../src/orchestration/persistence/in-memory-execution-store";
import type {
  ExecutionStore,
  StoredExecution,
  UpdateExecutionInput,
} from "../../../src/orchestration/persistence/execution-store";
import type { AgentDefinitionInput } from "../../../src/orchestration/contracts/agent";
import type {
  AgentExecution,
  CreateAgentExecutionInput,
  ExecutionJsonValue,
} from "../../../src/orchestration/execution/execution-contracts";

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

function createManager(): AgentExecutionManager {
  const registry = new AgentRegistry();
  registry.register(agentDefinition);
  return new AgentExecutionManager(registry);
}

function makeInput(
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

function createExecution(
  manager: AgentExecutionManager,
  overrides: Partial<CreateAgentExecutionInput> = {},
): AgentExecution {
  return manager.createExecution(makeInput(overrides));
}

class RevisionConflictStore implements ExecutionStore {
  constructor(private readonly delegate: InMemoryExecutionStore) {}

  createExecution(execution: AgentExecution): StoredExecution {
    return this.delegate.createExecution(execution);
  }

  getExecution(executionId: string): StoredExecution {
    return this.delegate.getExecution(executionId);
  }

  listExecutionsByWorkflow(workflowRunId: string): readonly StoredExecution[] {
    return this.delegate.listExecutionsByWorkflow(workflowRunId);
  }

  listExecutionsByAgent(agentId: string): readonly StoredExecution[] {
    return this.delegate.listExecutionsByAgent(agentId);
  }

  updateExecution(input: UpdateExecutionInput): StoredExecution {
    const actualRevision = this.delegate.getExecution(input.executionId).revision + 1;
    throw new ExecutionRevisionConflictError(
      input.executionId,
      input.expectedRevision,
      actualRevision,
    );
  }

  listRecoverableExecutions(): readonly StoredExecution[] {
    return this.delegate.listRecoverableExecutions();
  }
}

describe("AgentExecutionManager", () => {
  it("uses the default in-memory store when none is injected", () => {
    const manager = createManager();
    createExecution(manager);

    expect(manager.getExecution("execution-1").status).toBe("pending");
  });

  it("supports an injected ExecutionStore", () => {
    const registry = new AgentRegistry();
    registry.register(agentDefinition);
    const store = new InMemoryExecutionStore();
    const manager = new AgentExecutionManager(registry, store);

    manager.createExecution(makeInput());
    expect(store.getExecution("execution-1").execution.status).toBe("pending");
  });

  it("persists lifecycle transitions through the injected store", () => {
    const registry = new AgentRegistry();
    registry.register(agentDefinition);
    const store = new InMemoryExecutionStore();
    const manager = new AgentExecutionManager(registry, store);
    createExecution(manager);

    manager.startExecution("execution-1", "2026-12-21T10:00:00Z");
    manager.completeExecution("execution-1", "done", "2026-12-21T10:00:01Z");

    expect(store.getExecution("execution-1")).toMatchObject({
      revision: 3,
      execution: { status: "succeeded", output: "done" },
    });
  });

  it("propagates store revision conflicts without overwriting newer state", () => {
    const registry = new AgentRegistry();
    registry.register(agentDefinition);
    const delegate = new InMemoryExecutionStore();
    const manager = new AgentExecutionManager(
      registry,
      new RevisionConflictStore(delegate),
    );
    createExecution(manager);

    expect(() => manager.startExecution(
      "execution-1",
      "2026-12-21T10:00:00Z",
    )).toThrow(ExecutionRevisionConflictError);
    expect(delegate.getExecution("execution-1").execution.status).toBe("pending");
  });

  it("creates a pending execution", () => {
    const execution = createExecution(createManager());

    expect(execution.status).toBe("pending");
    expect(execution.startedAt).toBeUndefined();
    expect(execution.completedAt).toBeUndefined();
    expect(execution.input).toEqual({ task: "implement feature" });
  });

  it("rejects execution for an unknown agent", () => {
    const manager = new AgentExecutionManager(new AgentRegistry());
    expect(() => manager.createExecution(makeInput()))
      .toThrow("Agent \"developer\" was not found");
  });

  it("starts a pending execution", () => {
    const manager = createManager();
    createExecution(manager);

    expect(manager.startExecution("execution-1", "2026-12-21T10:00:00Z"))
      .toMatchObject({ status: "running", startedAt: "2026-12-21T10:00:00Z" });
  });

  it("completes a running execution", () => {
    const manager = createManager();
    createExecution(manager);
    manager.startExecution("execution-1", "2026-12-21T10:00:00Z");

    expect(manager.completeExecution(
      "execution-1",
      { result: "done" },
      "2026-12-21T10:00:01Z",
    )).toMatchObject({
      status: "succeeded",
      output: { result: "done" },
      completedAt: "2026-12-21T10:00:01Z",
    });
  });

  it("fails a running execution with typed error information", () => {
    const manager = createManager();
    createExecution(manager);
    manager.startExecution("execution-1", "2026-12-21T10:00:00Z");

    expect(manager.failExecution(
      "execution-1",
      { code: "AGENT_FAILURE", message: "Could not complete" },
      "2026-12-21T10:00:01Z",
    )).toMatchObject({
      status: "failed",
      error: { code: "AGENT_FAILURE", message: "Could not complete" },
      completedAt: "2026-12-21T10:00:01Z",
    });
  });

  it("cancels a pending execution", () => {
    const manager = createManager();
    createExecution(manager);

    expect(manager.cancelExecution(
      "execution-1",
      "No longer needed",
      "2026-12-21T10:00:00Z",
    )).toMatchObject({
      status: "cancelled",
      cancellationReason: "No longer needed",
      completedAt: "2026-12-21T10:00:00Z",
    });
  });

  it("cancels a running execution", () => {
    const manager = createManager();
    createExecution(manager);
    manager.startExecution("execution-1", "2026-12-21T10:00:00Z");

    expect(manager.cancelExecution(
      "execution-1",
      "Cancelled by user",
      "2026-12-21T10:00:01Z",
    )).toMatchObject({ status: "cancelled", startedAt: "2026-12-21T10:00:00Z" });
  });

  it("rejects invalid lifecycle transitions", () => {
    const manager = createManager();
    createExecution(manager);

    expect(() => manager.completeExecution(
      "execution-1",
      { result: "too early" },
      "2026-12-21T10:00:01Z",
    )).toThrow(InvalidExecutionTransitionError);
    manager.startExecution("execution-1", "2026-12-21T10:00:00Z");
    manager.completeExecution("execution-1", "done", "2026-12-21T10:00:01Z");
    expect(() => manager.cancelExecution(
      "execution-1",
      "too late",
      "2026-12-21T10:00:02Z",
    )).toThrow(InvalidExecutionTransitionError);
  });

  it("rejects duplicate execution IDs", () => {
    const manager = createManager();
    createExecution(manager);

    expect(() => manager.createExecution(makeInput()))
      .toThrow(DuplicateExecutionError);
  });

  it("rejects invalid attempt numbers", () => {
    const manager = createManager();
    expect(() => manager.createExecution(makeInput({ attempt: 0 })))
      .toThrow(InvalidExecutionRecordError);
  });

  it("validates timestamps and chronological order", () => {
    const manager = createManager();
    createExecution(manager);

    expect(() => manager.startExecution("execution-1", "not-a-date"))
      .toThrow(InvalidExecutionRecordError);
    manager.startExecution("execution-1", "2026-12-21T10:00:00Z");
    expect(() => manager.completeExecution(
      "execution-1",
      "done",
      "2026-12-21T09:59:59Z",
    )).toThrow(InvalidExecutionRecordError);
  });

  it("preserves workflow, correlation, attempt and parent execution lineage", () => {
    const manager = createManager();
    createExecution(manager, {
      executionId: "parent-execution",
      stepId: "analyze",
      workflowRunId: "workflow-run-9",
    });
    const execution = createExecution(manager, {
      executionId: "execution-2",
      parentExecutionId: "parent-execution",
      workflowRunId: "workflow-run-9",
      stepId: "implement",
      correlationId: "correlation-9",
      attempt: 1,
    });

    expect(execution).toMatchObject({
      executionId: "execution-2",
      parentExecutionId: "parent-execution",
      workflowRunId: "workflow-run-9",
      stepId: "implement",
      correlationId: "correlation-9",
      attempt: 1,
    });
  });

  it("rejects a missing parent execution", () => {
    const manager = createManager();
    expect(() => createExecution(manager, {
      parentExecutionId: "missing-parent",
    })).toThrow(ExecutionParentNotFoundError);
  });

  it("rejects a parent from another workflow run", () => {
    const manager = createManager();
    createExecution(manager, { workflowRunId: "workflow-run-parent" });

    expect(() => createExecution(manager, {
      executionId: "child-execution",
      workflowRunId: "workflow-run-child",
      parentExecutionId: "execution-1",
    })).toThrow(InvalidExecutionLineageError);
  });

  it("rejects an execution that references itself as parent", () => {
    const manager = createManager();
    expect(() => createExecution(manager, {
      parentExecutionId: "execution-1",
    })).toThrow(InvalidExecutionLineageError);
  });

  it("rejects circular ancestry in existing parent records", () => {
    const registry = new AgentRegistry();
    registry.register(agentDefinition);
    const store = new InMemoryExecutionStore();
    const manager = new AgentExecutionManager(registry, store);
    createExecution(manager, {
      executionId: "root-execution",
      stepId: "root-step",
    });
    createExecution(manager, {
      executionId: "child-execution",
      workflowRunId: "workflow-run-1",
      stepId: "child-step",
      parentExecutionId: "root-execution",
    });

    const storage = store as unknown as {
      records: Map<string, StoredExecution>;
    };
    const root = storage.records.get("root-execution");
    if (!root) throw new Error("Expected root execution in test fixture");
    storage.records.set("root-execution", {
      ...root,
      execution: {
        ...root.execution,
        parentExecutionId: "child-execution",
      },
    });

    expect(() => createExecution(manager, {
      executionId: "leaf-execution",
      stepId: "leaf-step",
      parentExecutionId: "child-execution",
    })).toThrow(InvalidExecutionLineageError);
  });

  it("accepts valid parent-child executions across workflow steps", () => {
    const manager = createManager();
    createExecution(manager, { executionId: "parent-execution", stepId: "analyze" });

    const child = createExecution(manager, {
      executionId: "child-execution",
      stepId: "implement",
      parentExecutionId: "parent-execution",
    });
    expect(child.parentExecutionId).toBe("parent-execution");
    expect(child.stepId).toBe("implement");
  });

  it("rejects duplicate attempts for the same workflow run and step", () => {
    const manager = createManager();
    createExecution(manager);

    expect(() => createExecution(manager, {
      executionId: "duplicate-attempt",
      attempt: 1,
    })).toThrow(DuplicateStepAttemptError);
  });

  it("accepts a sequential retry after the previous attempt fails without mutating it", () => {
    const manager = createManager();
    createExecution(manager);
    manager.startExecution("execution-1", "2026-12-21T10:00:00Z");
    const previous = manager.failExecution(
      "execution-1",
      { code: "FAILED", message: "first attempt failed" },
      "2026-12-21T10:00:01Z",
    );

    const retry = createExecution(manager, {
      executionId: "execution-2",
      parentExecutionId: "execution-1",
      attempt: 2,
      isRetry: true,
    });

    expect(retry).toMatchObject({
      attempt: 2,
      isRetry: true,
      parentExecutionId: "execution-1",
      status: "pending",
    });
    expect(manager.getExecution("execution-1")).toEqual(previous);
  });

  it("rejects a retry whose parent did not fail", () => {
    const manager = createManager();
    createExecution(manager);
    manager.startExecution("execution-1", "2026-12-21T10:00:00Z");
    manager.completeExecution("execution-1", "done", "2026-12-21T10:00:01Z");

    expect(() => createExecution(manager, {
      executionId: "execution-2",
      parentExecutionId: "execution-1",
      attempt: 2,
      isRetry: true,
    })).toThrow(InvalidExecutionRetryError);
  });

  it("does not allow returned error objects to mutate stored executions", () => {
    const manager = createManager();
    createExecution(manager);
    manager.startExecution("execution-1", "2026-12-21T10:00:00Z");
    const failed = manager.failExecution(
      "execution-1",
      { code: "FAILED", message: "original" },
      "2026-12-21T10:00:01Z",
    );

    if (!failed.error) throw new Error("Expected error payload in failed execution");
    failed.error.code = "MUTATED";
    failed.error.message = "changed";
    expect(manager.getExecution("execution-1").error)
      .toEqual({ code: "FAILED", message: "original" });
  });

  it("retrieves an execution by ID and reports missing records", () => {
    const manager = createManager();
    createExecution(manager);

    expect(manager.getExecution("execution-1").executionId).toBe("execution-1");
    expect(() => manager.getExecution("missing")).toThrow(ExecutionNotFoundError);
  });

  it("filters executions by workflow run", () => {
    const manager = createManager();
    createExecution(manager);
    createExecution(manager, {
      executionId: "execution-2",
      workflowRunId: "workflow-run-2",
    });

    expect(manager.getExecutionsByWorkflow("workflow-run-1").map((item) => item.executionId))
      .toEqual(["execution-1"]);
  });

  it("filters executions by agent", () => {
    const registry = new AgentRegistry();
    registry.register(agentDefinition);
    registry.register({ ...agentDefinition, id: "qa", role: "QA & Test Intelligence" });
    const manager = new AgentExecutionManager(registry);
    createExecution(manager);
    createExecution(manager, {
      executionId: "execution-2",
      agentId: "qa",
      stepId: "verify",
    });

    expect(manager.getExecutionsByAgent("qa").map((item) => item.executionId))
      .toEqual(["execution-2"]);
  });

  it("returns defensive copies of execution records and nested JSON", () => {
    const manager = createManager();
    const originalInput = { nested: { value: "before" } };
    createExecution(manager, { input: originalInput });
    originalInput.nested.value = "changed externally";

    const returned = manager.getExecution("execution-1");
    (returned.input as { nested: { value: string } }).nested.value = "changed by caller";
    expect((manager.getExecution("execution-1").input as { nested: { value: string } })
      .nested.value).toBe("before");

    manager.startExecution("execution-1", "2026-12-21T10:00:00Z");
    const completed = manager.completeExecution(
      "execution-1",
      { nested: { result: "done" } },
      "2026-12-21T10:00:01Z",
    );
    (completed.output as { nested: { result: string } }).nested.result = "mutated";
    expect((manager.getExecution("execution-1").output as { nested: { result: string } })
      .nested.result).toBe("done");
  });

  it("rejects invalid output and error payloads", () => {
    const manager = createManager();
    createExecution(manager);
    manager.startExecution("execution-1", "2026-12-21T10:00:00Z");

    expect(() => manager.completeExecution(
      "execution-1",
      undefined as unknown as ExecutionJsonValue,
      "2026-12-21T10:00:01Z",
    )).toThrow(InvalidExecutionRecordError);
    expect(() => manager.failExecution(
      "execution-1",
      { code: "", message: "" },
      "2026-12-21T10:00:01Z",
    )).toThrow(InvalidExecutionRecordError);
  });

  it("rejects non-JSON input payloads", () => {
    const manager = createManager();
    const input = {
      nested: () => "not serializable",
    } as unknown as ExecutionJsonValue;
    expect(() => manager.createExecution(makeInput({ input })))
      .toThrow(InvalidExecutionRecordError);
  });

  it("returns empty results when no executions exist", () => {
    const manager = createManager();
    expect(manager.getExecutionsByWorkflow("workflow-run-1")).toEqual([]);
    expect(manager.getExecutionsByAgent("developer")).toEqual([]);
    expect(() => manager.getExecution("missing")).toThrow(ExecutionNotFoundError);
  });
});
