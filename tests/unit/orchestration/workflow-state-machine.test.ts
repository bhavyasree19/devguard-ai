import { describe, expect, it } from "vitest";
import {
  DependenciesNotSatisfied,
  ConcurrentStepExecution,
  InvalidExecutionId,
  InvalidStepTransition,
  InvalidWorkflowCompletion,
  InvalidWorkflowDefinition,
  InvalidWorkflowLifecycle,
  InvalidWorkflowTransition,
  InvalidTimestamp,
  UnknownStep,
  canStartStep,
  getReadySteps,
  transitionStep,
  transitionWorkflow,
} from "../../../src/orchestration/workflow-state-machine";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  type WorkflowStatus,
  type WorkflowStepStatus,
} from "../../../src/orchestration/contracts/workflow";

const definition = WorkflowDefinitionSchema.parse({
  id: "delivery",
  name: "Delivery",
  version: "1.0.0",
  steps: [
    { id: "analyze", name: "Analyze", agentId: "analyst", dependencies: [] },
    { id: "build", name: "Build", agentId: "developer", dependencies: ["analyze"] },
    { id: "test", name: "Test", agentId: "qa", dependencies: ["build"] },
  ],
});

function makeState(status: "pending" | "running" | "awaiting_approval" | "completed" | "failed" | "cancelled" = "running") {
  return WorkflowStateSchema.parse({
    workflowId: "delivery",
    workflowRunId: "run-1",
    status,
    currentStepId: null,
    nextStepId: "analyze",
    completedStepIds: [],
    stepStates: [
      { stepId: "analyze", status: "pending", attemptCount: 0 },
      { stepId: "build", status: "pending", attemptCount: 0 },
      { stepId: "test", status: "pending", attemptCount: 0 },
    ],
    pendingApprovalId: null,
    startedAt: "2026-12-21T10:00:00Z",
    updatedAt: "2026-12-21T10:00:00Z",
    completedAt: status === "completed" || status === "failed" || status === "cancelled"
      ? "2026-12-21T10:00:00Z"
      : undefined,
  });
}

describe("workflow state machine", () => {
  it("supports every legal workflow transition", () => {
    let state = makeState("pending");
    state = transitionWorkflow(definition, state, "running", "2026-12-21T10:00:01Z");
    state = transitionWorkflow(definition, state, "awaiting_approval", "2026-12-21T10:00:02Z");
    state = transitionWorkflow(definition, state, "running", "2026-12-21T10:00:03Z");

    state = WorkflowStateSchema.parse({
      ...state,
      stepStates: definition.steps.map((step) => ({
        stepId: step.id,
        status: "completed",
        startedAt: "2026-12-21T10:00:00Z",
        completedAt: "2026-12-21T10:00:04Z",
        attemptCount: 1,
      })),
      completedStepIds: definition.steps.map((step) => step.id),
    });
    state = transitionWorkflow(definition, state, "completed", "2026-12-21T10:00:04Z");

    expect(state.status).toBe("completed");

    expect(transitionWorkflow(definition, makeState("pending"), "cancelled", "2026-12-21T10:00:01Z").status).toBe("cancelled");
    expect(transitionWorkflow(definition, makeState("running"), "awaiting_approval", "2026-12-21T10:00:01Z").status).toBe("awaiting_approval");
    expect(transitionWorkflow(definition, makeState("running"), "cancelled", "2026-12-21T10:00:01Z").status).toBe("cancelled");
    expect(transitionWorkflow(definition, makeState("running"), "failed", "2026-12-21T10:00:01Z").status).toBe("failed");
    expect(transitionWorkflow(definition, makeState("awaiting_approval"), "running", "2026-12-21T10:00:01Z").status).toBe("running");
    expect(transitionWorkflow(definition, makeState("awaiting_approval"), "failed", "2026-12-21T10:00:01Z").status).toBe("failed");
    expect(transitionWorkflow(definition, makeState("awaiting_approval"), "cancelled", "2026-12-21T10:00:01Z").status).toBe("cancelled");
    expect(transitionWorkflow(definition, makeState("failed"), "running", "2026-12-21T10:00:01Z", { operation: "resume" }).status).toBe("running");
  });

  it("rejects illegal workflow transitions", () => {
    expect(() => transitionWorkflow(definition, makeState("pending"), "completed", "2026-12-21T10:00:01Z"))
      .toThrow(InvalidWorkflowTransition);
    expect(() => transitionWorkflow(definition, makeState("completed"), "running", "2026-12-21T10:00:01Z"))
      .toThrow(InvalidWorkflowTransition);
    expect(() => transitionWorkflow(definition, makeState("failed"), "running", "2026-12-21T10:00:01Z"))
      .toThrow(InvalidWorkflowTransition);
  });

  it("supports every legal step transition", () => {
    let state = transitionStep(definition, makeState(), "analyze", "running", "2026-12-21T10:00:01Z", { executionId: "exec-1" });
    state = transitionStep(definition, state, "analyze", "completed", "2026-12-21T10:00:02Z");
    expect(state.stepStates.find((step) => step.stepId === "analyze")?.status).toBe("completed");

    state = transitionStep(definition, makeState(), "analyze", "skipped", "2026-12-21T10:00:01Z");
    expect(state.stepStates.find((step) => step.stepId === "analyze")?.status).toBe("skipped");

    state = transitionStep(definition, makeState(), "analyze", "cancelled", "2026-12-21T10:00:01Z");
    expect(state.stepStates.find((step) => step.stepId === "analyze")?.status).toBe("cancelled");
  });

  it("rejects illegal step transitions and protects terminal states", () => {
    expect(() => transitionStep(definition, makeState(), "analyze", "completed", "2026-12-21T10:00:01Z"))
      .toThrow(InvalidStepTransition);

    const completed = transitionStep(
      definition,
      transitionStep(definition, makeState(), "analyze", "running", "2026-12-21T10:00:01Z", { executionId: "exec-analyze" }),
      "analyze",
      "completed",
      "2026-12-21T10:00:02Z",
    );
    expect(() => transitionStep(definition, completed, "analyze", "running", "2026-12-21T10:00:03Z"))
      .toThrow(InvalidStepTransition);

    expect(() => transitionStep(definition, makeState(), "analyze", "failed", "2026-12-21T10:00:01Z", { errorSummary: "failure" }))
      .toThrow(InvalidStepTransition);
  });

  it("blocks steps with incomplete dependencies and allows completed dependencies", () => {
    expect(() => transitionStep(definition, makeState(), "build", "running", "2026-12-21T10:00:01Z"))
      .toThrow(DependenciesNotSatisfied);

    let state = transitionStep(definition, makeState(), "analyze", "running", "2026-12-21T10:00:01Z", { executionId: "exec-analyze" });
    state = transitionStep(definition, state, "analyze", "completed", "2026-12-21T10:00:02Z");

    expect(canStartStep(definition, state, "build")).toBe(true);
    state = transitionStep(definition, state, "build", "running", "2026-12-21T10:00:03Z", { executionId: "exec-build" });
    expect(state.stepStates.find((step) => step.stepId === "build")?.status).toBe("running");
  });

  it("rejects unknown step IDs", () => {
    expect(() => transitionStep(definition, makeState(), "missing", "running", "2026-12-21T10:00:01Z"))
      .toThrow(UnknownStep);
    expect(() => canStartStep(definition, makeState(), "missing")).toThrow(UnknownStep);
  });

  it("returns ready steps in dependency order", () => {
    expect(getReadySteps(definition, makeState())).toEqual(["analyze"]);

    let state = transitionStep(definition, makeState(), "analyze", "running", "2026-12-21T10:00:01Z", { executionId: "exec-analyze" });
    state = transitionStep(definition, state, "analyze", "completed", "2026-12-21T10:00:02Z");
    expect(getReadySteps(definition, state)).toEqual(["build"]);
  });

  it("increments attempt count on an explicit retry", () => {
    let state = transitionStep(definition, makeState(), "analyze", "running", "2026-12-21T10:00:01Z", { executionId: "exec-1" });
    state = transitionStep(definition, state, "analyze", "failed", "2026-12-21T10:00:02Z", { errorSummary: "test failure" });
    state = transitionStep(definition, state, "analyze", "running", "2026-12-21T10:00:03Z", {
      operation: "retry",
      executionId: "exec-2",
    });

    const retried = state.stepStates.find((step) => step.stepId === "analyze");
    expect(retried?.attemptCount).toBe(2);
    expect(retried?.executionId).toBe("exec-2");
  });

  it("rejects workflow completion with unfinished steps or pending approval", () => {
    expect(() => transitionWorkflow(definition, makeState("running"), "completed", "2026-12-21T10:00:01Z"))
      .toThrow(InvalidWorkflowCompletion);

    const awaiting = WorkflowStateSchema.parse({
      ...makeState("running"),
      pendingApprovalId: "approval-1",
    });
    expect(() => transitionWorkflow(definition, awaiting, "completed", "2026-12-21T10:00:01Z"))
      .toThrow(InvalidWorkflowCompletion);
  });

  it("does not mutate the original workflow state", () => {
    const original = makeState();
    const snapshot = JSON.stringify(original);
    const next = transitionStep(definition, original, "analyze", "running", "2026-12-21T10:00:01Z", { executionId: "exec-analyze" });

    expect(JSON.stringify(original)).toBe(snapshot);
    expect(next).not.toBe(original);
    expect(next.stepStates).not.toBe(original.stepStates);
  });

  it("rejects duplicate execution IDs", () => {
    let state = transitionStep(definition, makeState(), "analyze", "running", "2026-12-21T10:00:01Z", { executionId: "exec-1" });
    state = transitionStep(definition, state, "analyze", "failed", "2026-12-21T10:00:02Z", { errorSummary: "failure" });

    expect(() => transitionStep(definition, state, "analyze", "running", "2026-12-21T10:00:03Z", {
      operation: "retry",
      executionId: "exec-1",
    })).toThrow(InvalidExecutionId);
  });

  it("preserves retry parent lineage", () => {
    let state = transitionStep(definition, makeState(), "analyze", "running", "2026-12-21T10:00:01Z", { executionId: "exec-1" });
    state = transitionStep(definition, state, "analyze", "failed", "2026-12-21T10:00:02Z", { errorSummary: "failure" });
    state = transitionStep(definition, state, "analyze", "running", "2026-12-21T10:00:03Z", {
      operation: "retry",
      executionId: "exec-2",
    });

    const retried = state.stepStates.find((step) => step.stepId === "analyze");
    expect(retried?.executionHistory).toHaveLength(2);
    expect(retried?.executionHistory[1]).toMatchObject({
      executionId: "exec-2",
      attempt: 2,
      parentExecutionId: "exec-1",
      outcome: "running",
    });
  });

  it("rejects retries before the previous execution completed", () => {
    let state = transitionStep(definition, makeState(), "analyze", "running", "2026-12-21T10:00:01Z", { executionId: "exec-1" });
    state = transitionStep(definition, state, "analyze", "failed", "2026-12-21T10:00:02Z", { errorSummary: "failure" });

    expect(() => transitionStep(definition, state, "analyze", "running", "2026-12-21T10:00:01Z", {
      operation: "retry",
      executionId: "exec-2",
    })).toThrow(InvalidTimestamp);
  });

  it("rejects invalid workflow definitions", () => {
    const invalidDefinition = {
      id: "invalid",
      name: "Invalid",
      version: "1.0.0",
      steps: [
        { id: "one", name: "One", agentId: "agent-1", dependencies: ["missing"] },
      ],
    };
    expect(() => transitionWorkflow(invalidDefinition, makeState("running"), "failed", "2026-12-21T10:00:01Z"))
      .toThrow(InvalidWorkflowDefinition);
  });

  it("rejects step execution outside a running workflow", () => {
    for (const status of ["pending", "awaiting_approval", "completed", "cancelled", "failed"] as const) {
      expect(() => transitionStep(definition, makeState(status), "analyze", "running", "2026-12-21T10:00:01Z", { executionId: `exec-${status}` }))
        .toThrow(InvalidWorkflowLifecycle);
    }
  });

  it("supports explicit resume of a failed workflow", () => {
    let workflow = transitionWorkflow(definition, makeState("failed"), "running", "2026-12-21T10:00:01Z", { operation: "resume" });
    let state = transitionStep(definition, workflow, "analyze", "running", "2026-12-21T10:00:02Z", { executionId: "exec-resume" });
    expect(state.status).toBe("running");
    expect(state.stepStates.find((step) => step.stepId === "analyze")?.status).toBe("running");
  });

  it("excludes failed, cancelled and skipped steps from ordinary readiness", () => {
    const state = WorkflowStateSchema.parse({
      ...makeState(),
      stepStates: [
        { stepId: "analyze", status: "failed", startedAt: "2026-12-21T10:00:00Z", completedAt: "2026-12-21T10:00:01Z", attemptCount: 1, errorSummary: "failure", executionHistory: [] },
        { stepId: "build", status: "cancelled", startedAt: "2026-12-21T10:00:00Z", completedAt: "2026-12-21T10:00:01Z", attemptCount: 1 },
        { stepId: "test", status: "skipped", attemptCount: 0 },
      ],
    });

    expect(getReadySteps(definition, state)).toEqual([]);
    expect(canStartStep(definition, state, "analyze")).toBe(false);
    expect(canStartStep(definition, state, "analyze", "retry")).toBe(true);
  });

  it("rejects concurrent running steps and preserves current-step consistency", () => {
    let state = transitionStep(definition, makeState(), "analyze", "running", "2026-12-21T10:00:01Z", { executionId: "exec-analyze" });
    expect(() => transitionStep(definition, state, "build", "running", "2026-12-21T10:00:02Z", { executionId: "exec-build" }))
      .toThrow(ConcurrentStepExecution);

    state = transitionStep(definition, state, "analyze", "completed", "2026-12-21T10:00:02Z");
    expect(state.currentStepId).toBeNull();
  });
});
