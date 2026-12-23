import { describe, expect, it } from "vitest";
import { ENGINEERING_WORKFLOW_DEFINITION } from "../../../src/orchestration/engineering-workflow";
import { EngineeringWorkflowCoordinator } from "../../../src/orchestration/engineering-coordinator";

describe("EngineeringWorkflowCoordinator", () => {
  it("uses the existing workflow dependency order", () => {
    expect(ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => step.id)).toEqual([
      "requirements",
      "architecture-impact",
      "manager-plan",
      "development",
      "qa-validation",
      "security-validation",
      "performance-validation",
      "code-review",
      "release-validation",
      "recovery-documentation",
      "manager-final",
    ]);
  });

  it("requires dependencies before a step is eligible", () => {
    const workflowStep = ENGINEERING_WORKFLOW_DEFINITION.steps.find((step) => step.id === "development");
    expect(workflowStep?.dependencies).toEqual(["manager-plan"]);
  });

  it("can be constructed with existing orchestrator, adapter and store boundaries", () => {
    const coordinator = new EngineeringWorkflowCoordinator({
      orchestrator: { startStepExecution: () => undefined },
      adapter: {} as never,
      coordinator: {} as never,
      backends: new Map(),
    });
    expect(coordinator).toBeInstanceOf(EngineeringWorkflowCoordinator);
  });
});
