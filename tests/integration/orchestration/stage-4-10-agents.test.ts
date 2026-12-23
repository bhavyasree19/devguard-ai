import { describe, expect, it } from "vitest";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import {
  PERFORMANCE_RESILIENCE_AGENT_ID,
  CODE_REVIEW_DEBATE_AGENT_ID,
  CICD_RELEASE_AGENT_ID,
  RECOVERY_DOCUMENTATION_AGENT_ID,
  ENGINEERING_MANAGER_AGENT_ID,
  registerStage410Agents,
} from "../../../src/orchestration/agent-definitions";

describe("Stage 4.10 agent registration", () => {
  it("registers all five specialists under stable ids and roles", () => {
    const registry = new AgentRegistry();
    registerStage410Agents(registry);
    expect(registry.get(PERFORMANCE_RESILIENCE_AGENT_ID).role).toBe("Performance & Resilience");
    expect(registry.get(CODE_REVIEW_DEBATE_AGENT_ID).role).toBe("Code Review & Debate");
    expect(registry.get(CICD_RELEASE_AGENT_ID).role).toBe("CI/CD & Release");
    expect(registry.get(RECOVERY_DOCUMENTATION_AGENT_ID).role).toBe("Recovery & Documentation");
    expect(registry.get(ENGINEERING_MANAGER_AGENT_ID).role).toBe("Engineering Manager");
  });
});
