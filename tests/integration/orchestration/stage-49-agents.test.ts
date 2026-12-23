import { describe, expect, it } from "vitest";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import {
  QA_TEST_INTELLIGENCE_AGENT_ID,
  SECURITY_RED_TEAM_AGENT_ID,
  registerStage49Agents,
} from "../../../src/orchestration/agent-definitions";

describe("Stage 4.9 agent registration", () => {
  it("registers QA and security agents under stable ids and roles", () => {
    const registry = new AgentRegistry();
    registerStage49Agents(registry);

    expect(registry.get(QA_TEST_INTELLIGENCE_AGENT_ID).role).toBe("QA & Test Intelligence");
    expect(registry.get(SECURITY_RED_TEAM_AGENT_ID).role).toBe("Security & Red-Team");
    expect(registry.findByRole("QA & Test Intelligence")).toHaveLength(1);
    expect(registry.findByRole("Security & Red-Team")).toHaveLength(1);
  });
});
