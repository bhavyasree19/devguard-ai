import { describe, expect, it } from "vitest";
import { ENGINEERING_WORKFLOW_DEFINITION, ENGINEERING_WORKFLOW_ID } from "../../../src/orchestration/engineering-workflow";
import { registerAllDevguardAgents } from "../../../src/orchestration/agent-definitions";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import {
  EngineeringApprovalCoordinator,
  ApprovalRequestSchema,
} from "../../../src/orchestration/engineering-approval";

describe("Stage 4.11 engineering workflow", () => {
  it("defines the sequential ten-agent engineering workflow", () => {
    expect(ENGINEERING_WORKFLOW_ID).toBe("devguard-engineering-workflow");
    expect(ENGINEERING_WORKFLOW_DEFINITION.steps).toHaveLength(11);
    expect(ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => step.id)).toEqual([
      "requirements", "architecture-impact", "manager-plan", "development",
      "qa-validation", "security-validation", "performance-validation",
      "code-review", "release-validation", "recovery-documentation", "manager-final",
    ]);
  });

  it("registers all agents referenced by the workflow", () => {
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    for (const step of ENGINEERING_WORKFLOW_DEFINITION.steps) {
      expect(registry.has(step.agentId)).toBe(true);
    }
  });

  it("records approval decisions and rejects double decisions", () => {
    const coordinator = new EngineeringApprovalCoordinator();
    const request = ApprovalRequestSchema.parse({
      approvalId: "approval-1",
      workflowRunId: "run-1",
      requestedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2026-01-01T01:00:00Z",
      reason: "Approve development",
      requestedBy: "engineering-manager",
    });
    coordinator.request(request);
    coordinator.decide({
      approvalId: "approval-1",
      workflowRunId: "run-1",
      decision: "approved",
      decidedAt: "2026-01-01T00:10:00Z",
      decidedBy: "human",
    });
    expect(coordinator.getHistory("approval-1")[0].decision).toBe("approved");
    expect(() => coordinator.decide({
      approvalId: "approval-1",
      workflowRunId: "run-1",
      decision: "rejected",
      decidedAt: "2026-01-01T00:11:00Z",
      decidedBy: "human",
    })).toThrow(/already decided/);
  });

  it("supports approval expiration/cancellation", () => {
    const coordinator = new EngineeringApprovalCoordinator(() => new Date("2026-01-01T01:00:00Z"));
    coordinator.request({
      approvalId: "approval-2",
      workflowRunId: "run-2",
      requestedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2026-01-01T00:30:00Z",
      reason: "Approve remediation",
      requestedBy: "engineering-manager",
    });
    expect(coordinator.expireApproval("approval-2").decision).toBe("cancelled");
  });
});
