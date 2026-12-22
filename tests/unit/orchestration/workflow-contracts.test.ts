import { describe, expect, it } from "vitest";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  CheckpointSchema,
} from "../../../src/orchestration/contracts/workflow";

describe("workflow contracts", () => {
  it("accepts a valid workflow definition and state", () => {
    const definition = WorkflowDefinitionSchema.parse({
      id: "feature-delivery",
      name: "Feature Delivery",
      version: "1.0.0",
      steps: [
        { id: "analyze", name: "Analyze", agentId: "product-analyst", dependencies: [] },
        { id: "implement", name: "Implement", agentId: "developer", dependencies: ["analyze"] },
        { id: "validate", name: "Validate", agentId: "qa", dependencies: ["implement"] },
      ],
    });

    expect(definition.steps).toHaveLength(3);
    expect(WorkflowStateSchema.parse({
      workflowId: "feature-delivery",
      workflowRunId: "run-1",
      status: "running",
      currentStepId: "implement",
      nextStepId: "validate",
      completedStepIds: ["analyze"],
      stepStates: [
        { stepId: "analyze", status: "completed", startedAt: "2026-12-21T10:00:00Z", completedAt: "2026-12-21T10:00:30Z", executionId: "exec-analyze", attemptCount: 1 },
        { stepId: "implement", status: "running", startedAt: "2026-12-21T10:00:30Z", executionId: "exec-implement", attemptCount: 1 },
        { stepId: "validate", status: "pending", attemptCount: 0 },
      ],
      pendingApprovalId: null,
      startedAt: "2026-12-21T10:00:00Z",
      updatedAt: "2026-12-21T10:01:00Z",
    }).currentStepId).toBe("implement");

    expect(CheckpointSchema.parse({
      id: "checkpoint-1",
      workflowId: "feature-delivery",
      workflowRunId: "run-1",
      version: 1,
      stateRevision: 1,
      state: {
        workflowId: "feature-delivery",
        workflowRunId: "run-1",
        status: "running",
        currentStepId: "implement",
        nextStepId: "validate",
        completedStepIds: ["analyze"],
        stepStates: [
          { stepId: "analyze", status: "completed", startedAt: "2026-12-21T10:00:00Z", completedAt: "2026-12-21T10:00:30Z", executionId: "exec-analyze", attemptCount: 1 },
          { stepId: "implement", status: "running", startedAt: "2026-12-21T10:00:30Z", executionId: "exec-implement", attemptCount: 1 },
          { stepId: "validate", status: "pending", attemptCount: 0 },
        ],
        pendingApprovalId: null,
        startedAt: "2026-12-21T10:00:00Z",
        updatedAt: "2026-12-21T10:01:00Z",
      },
      createdAt: "2026-12-21T10:01:00Z",
    }).version).toBe(1);
  });

  it("rejects missing required fields", () => {
    expect(WorkflowDefinitionSchema.safeParse({
      id: "feature-delivery",
      name: "Feature Delivery",
      version: "1.0.0",
    }).success).toBe(false);
  });

  it("rejects unknown workflow dependencies", () => {
    expect(WorkflowDefinitionSchema.safeParse({
      id: "feature-delivery",
      name: "Feature Delivery",
      version: "1.0.0",
      steps: [
        { id: "implement", name: "Implement", agentId: "developer", dependencies: ["missing"] },
      ],
    }).success).toBe(false);
  });

  it("rejects self and cyclic dependencies", () => {
    expect(WorkflowDefinitionSchema.safeParse({
      id: "cyclic",
      name: "Cyclic",
      version: "1.0.0",
      steps: [
        { id: "one", name: "One", agentId: "agent-a", dependencies: ["one"] },
      ],
    }).success).toBe(false);

    expect(WorkflowDefinitionSchema.safeParse({
      id: "cyclic",
      name: "Cyclic",
      version: "1.0.0",
      steps: [
        { id: "one", name: "One", agentId: "agent-a", dependencies: ["two"] },
        { id: "two", name: "Two", agentId: "agent-b", dependencies: ["one"] },
      ],
    }).success).toBe(false);
  });

  it("rejects duplicate step IDs", () => {
    expect(WorkflowDefinitionSchema.safeParse({
      id: "duplicates",
      name: "Duplicates",
      version: "1.0.0",
      steps: [
        { id: "same", name: "One", agentId: "agent-a", dependencies: [] },
        { id: "same", name: "Two", agentId: "agent-b", dependencies: [] },
      ],
    }).success).toBe(false);
  });

  it("rejects a three-node dependency cycle", () => {
    expect(WorkflowDefinitionSchema.safeParse({
      id: "three-cycle",
      name: "Three Cycle",
      version: "1.0.0",
      steps: [
        { id: "one", name: "One", agentId: "agent-a", dependencies: ["three"] },
        { id: "two", name: "Two", agentId: "agent-b", dependencies: ["one"] },
        { id: "three", name: "Three", agentId: "agent-c", dependencies: ["two"] },
      ],
    }).success).toBe(false);
  });

  it("rejects a longer dependency cycle", () => {
    expect(WorkflowDefinitionSchema.safeParse({
      id: "long-cycle",
      name: "Long Cycle",
      version: "1.0.0",
      steps: [
        { id: "one", name: "One", agentId: "agent-a", dependencies: ["four"] },
        { id: "two", name: "Two", agentId: "agent-b", dependencies: ["one"] },
        { id: "three", name: "Three", agentId: "agent-c", dependencies: ["two"] },
        { id: "four", name: "Four", agentId: "agent-d", dependencies: ["three"] },
      ],
    }).success).toBe(false);
  });

  it("accepts an acyclic graph with multiple dependencies", () => {
    expect(WorkflowDefinitionSchema.safeParse({
      id: "diamond",
      name: "Diamond",
      version: "1.0.0",
      steps: [
        { id: "start", name: "Start", agentId: "agent-a", dependencies: [] },
        { id: "left", name: "Left", agentId: "agent-b", dependencies: ["start"] },
        { id: "right", name: "Right", agentId: "agent-c", dependencies: ["start"] },
        { id: "finish", name: "Finish", agentId: "agent-d", dependencies: ["left", "right"] },
      ],
    }).success).toBe(true);
  });

  it("rejects impossible workflow and checkpoint timestamps", () => {
    expect(WorkflowStateSchema.safeParse({
      workflowId: "feature-delivery",
      workflowRunId: "run-1",
      status: "running",
      currentStepId: "implement",
      nextStepId: "validate",
      completedStepIds: [],
      stepStates: [
        { stepId: "implement", status: "running", startedAt: "2026-12-21T10:00:00Z", attemptCount: 1 },
      ],
      pendingApprovalId: null,
      startedAt: "2026-12-21T10:00:00Z",
      updatedAt: "2026-12-21T09:59:59Z",
    }).success).toBe(false);

    expect(CheckpointSchema.safeParse({
      id: "checkpoint-time",
      workflowId: "feature-delivery",
      workflowRunId: "run-1",
      version: 1,
      stateRevision: 1,
      state: {
        workflowId: "feature-delivery",
        workflowRunId: "run-1",
        status: "running",
        currentStepId: "implement",
        nextStepId: "validate",
        completedStepIds: [],
        stepStates: [
          { stepId: "implement", status: "running", startedAt: "2026-12-21T10:00:00Z", attemptCount: 1 },
        ],
        pendingApprovalId: null,
        startedAt: "2026-12-21T10:00:00Z",
        updatedAt: "2026-12-21T10:00:01Z",
      },
      createdAt: "2026-12-21T09:59:59Z",
    }).success).toBe(false);
  });
});
