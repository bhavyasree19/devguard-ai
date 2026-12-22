import { describe, expect, it } from "vitest";
import {
  AgentRegistry,
  AgentNotFoundError,
  DuplicateAgentError,
  InvalidAgentDefinitionError,
} from "../../../src/orchestration/agent-registry";
import {
  AgentDefinitionSchema,
  type AgentDefinition,
  type AgentDefinitionInput,
} from "../../../src/orchestration/contracts/agent";

function makeAgent(
  id: string,
  role: AgentDefinition["role"] = "Developer",
  capabilities: readonly string[] = [],
): AgentDefinition {
  return AgentDefinitionSchema.parse({
    id,
    role,
    version: "1.0.0",
    description: `Agent ${id}`,
    inputSchemaId: `${id}.input`,
    outputSchemaId: `${id}.output`,
    executionPolicy: { timeoutMs: 30_000, maxAttempts: 2 },
    enabled: true,
    capabilities: [...capabilities],
  });
}

describe("AgentRegistry", () => {
  it("registers a valid agent successfully", () => {
    const registry = new AgentRegistry();
    expect(registry.register(makeAgent("developer")).id).toBe("developer");
    expect(registry.has("developer")).toBe(true);
  });

  it("accepts legacy input without capabilities and normalizes it", () => {
    const legacyDefinition: AgentDefinitionInput = {
      id: "legacy-developer",
      role: "Developer",
      version: "1.0.0",
      description: "Implements changes.",
      inputSchemaId: "developer.input",
      outputSchemaId: "developer.output",
      executionPolicy: { timeoutMs: 30_000, maxAttempts: 2 },
      enabled: true,
    };
    const registry = new AgentRegistry();

    expect(registry.register(legacyDefinition).capabilities).toEqual([]);
    expect(registry.get("legacy-developer").capabilities).toEqual([]);
  });

  it("preserves explicitly supplied capabilities", () => {
    const registry = new AgentRegistry();
    const registered = registry.register(
      makeAgent("capable-developer", "Developer", ["typescript"]),
    );

    expect(registered.capabilities).toEqual(["typescript"]);
  });

  it("rejects duplicate agent registration", () => {
    const registry = new AgentRegistry();
    registry.register(makeAgent("developer"));
    expect(() => registry.register(makeAgent("developer")))
      .toThrow(DuplicateAgentError);
  });

  it("retrieves a registered agent by ID", () => {
    const registry = new AgentRegistry();
    registry.register(makeAgent("developer"));
    expect(registry.get("developer").id).toBe("developer");
  });

  it("handles retrieval of a missing agent", () => {
    const registry = new AgentRegistry();
    expect(() => registry.get("missing")).toThrow(AgentNotFoundError);
  });

  it("returns all registered agents", () => {
    const registry = new AgentRegistry();
    registry.register(makeAgent("developer"));
    registry.register(makeAgent("analyst", "Product Analyst"));
    expect(registry.getAll().map((agent) => agent.id).sort())
      .toEqual(["analyst", "developer"]);
  });

  it("filters agents by role", () => {
    const registry = new AgentRegistry();
    registry.register(makeAgent("developer"));
    registry.register(makeAgent("analyst", "Product Analyst"));
    expect(registry.findByRole("Product Analyst").map((agent) => agent.id))
      .toEqual(["analyst"]);
  });

  it("filters agents by capability", () => {
    const registry = new AgentRegistry();
    registry.register(makeAgent("developer", "Developer", ["typescript", "testing"]));
    registry.register(makeAgent("reviewer", "Code Review & Debate", ["testing"]));

    expect(registry.findByCapability("typescript").map((agent) => agent.id))
      .toEqual(["developer"]);
  });

  it("unregisters an existing agent", () => {
    const registry = new AgentRegistry();
    registry.register(makeAgent("developer"));
    expect(registry.unregister("developer")).toBe(true);
    expect(registry.has("developer")).toBe(false);
  });

  it("handles unregistering a missing agent", () => {
    const registry = new AgentRegistry();
    expect(registry.unregister("missing")).toBe(false);
  });

  it("rejects invalid agent definitions", () => {
    const registry = new AgentRegistry();
    expect(() => registry.register({
      ...makeAgent("developer"),
      role: "Unknown Role",
    } as unknown as AgentDefinition)).toThrow(InvalidAgentDefinitionError);
  });

  it("rejects empty agent IDs", () => {
    const registry = new AgentRegistry();
    expect(() => registry.register({
      ...makeAgent("placeholder"),
      id: "",
    }))
      .toThrow(InvalidAgentDefinitionError);
  });

  it("returns objects that cannot mutate registry state", () => {
    const registry = new AgentRegistry();
    registry.register(makeAgent("developer", "Developer", ["typescript"]));

    const returned = registry.get("developer");
    returned.description = "mutated";
    returned.executionPolicy.timeoutMs = 1;
    returned.capabilities.push("mutated");

    const registered = registry.get("developer");
    expect(registered.description).toBe("Agent developer");
    expect(registered.executionPolicy.timeoutMs).toBe(30_000);
    expect(registered.capabilities).toEqual(["typescript"]);

    const all = registry.getAll();
    all[0].description = "also mutated";
    expect(registry.get("developer").description).toBe("Agent developer");
  });

  it("works with an empty registry", () => {
    const registry = new AgentRegistry();
    expect(registry.getAll()).toEqual([]);
    expect(registry.findByRole("Developer")).toEqual([]);
    expect(registry.findByCapability("typescript")).toEqual([]);
  });

  it("registers multiple different agents correctly", () => {
    const registry = new AgentRegistry();
    for (const id of ["product", "developer", "qa", "security"]) {
      registry.register(makeAgent(id));
    }
    expect(registry.getAll()).toHaveLength(4);
  });
});
