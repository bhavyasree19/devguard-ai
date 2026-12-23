import { WorkflowDefinitionSchema, type WorkflowDefinition } from "./contracts/workflow";
import {
  PRODUCT_ANALYST_AGENT_ID,
  ARCHITECTURE_ANALYST_AGENT_ID,
  QA_TEST_INTELLIGENCE_AGENT_ID,
  SECURITY_RED_TEAM_AGENT_ID,
  PERFORMANCE_RESILIENCE_AGENT_ID,
  CODE_REVIEW_DEBATE_AGENT_ID,
  CICD_RELEASE_AGENT_ID,
  RECOVERY_DOCUMENTATION_AGENT_ID,
  ENGINEERING_MANAGER_AGENT_ID,
  DEVELOPER_AGENT_ID,
} from "./agent-definitions";

export const ENGINEERING_WORKFLOW_ID = "devguard-engineering-workflow";

const step = (
  id: string,
  name: string,
  agentId: string,
  dependencies: readonly string[] = [],
) => ({ id, name, agentId, dependencies: [...dependencies] });

const previous = (id: string) => [id];

/** Sequential DEVGUARD engineering workflow adapted to the existing one-running-step invariant. */
export const ENGINEERING_WORKFLOW_DEFINITION: WorkflowDefinition =
  WorkflowDefinitionSchema.parse({
    id: ENGINEERING_WORKFLOW_ID,
    name: "DEVGUARD Engineering Workflow",
    version: "1.0.0",
    description: "Ten-agent engineering workflow coordinated through DEVGUARD's existing sequential workflow state machine.",
    steps: [
      step("requirements", "Requirement Analysis", PRODUCT_ANALYST_AGENT_ID),
      step("architecture-impact", "Architecture & Impact Analysis", ARCHITECTURE_ANALYST_AGENT_ID, previous("requirements")),
      step("manager-plan", "Engineering Manager Plan & Approval", ENGINEERING_MANAGER_AGENT_ID, previous("architecture-impact")),
      step("development", "Development", DEVELOPER_AGENT_ID, previous("manager-plan")),
      step("qa-validation", "QA Validation", QA_TEST_INTELLIGENCE_AGENT_ID, previous("development")),
      step("security-validation", "Security Validation", SECURITY_RED_TEAM_AGENT_ID, previous("qa-validation")),
      step("performance-validation", "Performance Validation", PERFORMANCE_RESILIENCE_AGENT_ID, previous("security-validation")),
      step("code-review", "Code Review & Debate", CODE_REVIEW_DEBATE_AGENT_ID, previous("performance-validation")),
      step("release-validation", "CI/CD & Release", CICD_RELEASE_AGENT_ID, previous("code-review")),
      step("recovery-documentation", "Recovery & Documentation", RECOVERY_DOCUMENTATION_AGENT_ID, previous("release-validation")),
      step("manager-final", "Engineering Manager Final Report", ENGINEERING_MANAGER_AGENT_ID, previous("recovery-documentation")),
    ],
  });
