import { describe, expect, it } from "vitest";
import { LifecycleEventSchema } from "../../../src/orchestration/contracts/events";

const envelope = {
  eventId: "event-1",
  workflowId: "feature-delivery",
  workflowRunId: "run-1",
  sequence: 1,
  timestamp: "2026-12-21T10:00:00Z",
};

describe("lifecycle event contracts", () => {
  it("accepts every lifecycle event discriminator", () => {
    const events = [
      { type: "workflow.started", payload: { message: "Started" } },
      { type: "workflow.completed", payload: { message: "Completed" } },
      { type: "workflow.failed", payload: { errorCode: "WF_FAILED", message: "Failed" } },
      { type: "step.started", payload: { stepId: "analyze" } },
      { type: "step.completed", payload: { stepId: "analyze" } },
      { type: "step.failed", payload: { stepId: "analyze", errorCode: "STEP_FAILED", message: "Failed" } },
      { type: "retry.scheduled", payload: { stepId: "analyze", attempt: 2, scheduledAt: "2026-12-21T10:00:05Z", reason: "Transient failure" } },
      { type: "approval.requested", payload: { approvalId: "approval-1", reason: "Release approval" } },
      { type: "approval.decided", payload: { approvalId: "approval-1", decision: "approved", decidedBy: "release-manager" } },
      { type: "checkpoint.saved", payload: { checkpointId: "checkpoint-1", checkpointVersion: 1 } },
    ] as const;

    for (const event of events) {
      expect(LifecycleEventSchema.parse({ ...envelope, ...event }).type).toBe(event.type);
    }
  });

  it("rejects missing required fields", () => {
    expect(LifecycleEventSchema.safeParse({
      type: "step.started",
      eventId: "event-1",
      workflowId: "feature-delivery",
      workflowRunId: "run-1",
      timestamp: "2026-12-21T10:00:00Z",
      payload: { stepId: "analyze" },
    }).success).toBe(false);
  });

  it("rejects invalid sequence values", () => {
    expect(LifecycleEventSchema.safeParse({
      ...envelope,
      sequence: 0,
      type: "workflow.started",
      payload: {},
    }).success).toBe(false);

    expect(LifecycleEventSchema.safeParse({
      ...envelope,
      sequence: -1,
      type: "workflow.started",
      payload: {},
    }).success).toBe(false);

    expect(LifecycleEventSchema.safeParse({
      ...envelope,
      sequence: 1.5,
      type: "workflow.started",
      payload: {},
    }).success).toBe(false);
  });

  it("rejects unknown discriminators and invalid payload discriminators", () => {
    expect(LifecycleEventSchema.safeParse({
      ...envelope,
      type: "workflow.cancelled",
      payload: {},
    }).success).toBe(false);

    expect(LifecycleEventSchema.safeParse({
      ...envelope,
      type: "approval.decided",
      payload: { approvalId: "approval-1", decision: "maybe", decidedBy: "manager" },
    }).success).toBe(false);
  });

  it("rejects retry schedules before the related event timestamp", () => {
    expect(LifecycleEventSchema.safeParse({
      ...envelope,
      type: "retry.scheduled",
      timestamp: "2026-12-21T10:00:10Z",
      payload: {
        stepId: "analyze",
        attempt: 2,
        scheduledAt: "2026-12-21T10:00:05Z",
        reason: "Transient failure",
      },
    }).success).toBe(false);
  });
});
