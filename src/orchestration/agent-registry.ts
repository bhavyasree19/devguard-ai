import { z } from "zod";
import {
  AgentDefinitionSchema,
  type AgentDefinition,
  type AgentDefinitionInput,
  type AgentId,
  type AgentRole,
} from "./contracts/agent";

/** Base class for agent-registry domain failures. */
export class AgentRegistryError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "AgentRegistryError";
    this.code = code;
  }
}

export class DuplicateAgentError extends AgentRegistryError {
  readonly agentId: AgentId;

  constructor(agentId: AgentId) {
    super("DUPLICATE_AGENT", `Agent "${agentId}" is already registered`);
    this.name = "DuplicateAgentError";
    this.agentId = agentId;
  }
}

export class AgentNotFoundError extends AgentRegistryError {
  readonly agentId: AgentId;

  constructor(agentId: AgentId) {
    super("AGENT_NOT_FOUND", `Agent "${agentId}" was not found`);
    this.name = "AgentNotFoundError";
    this.agentId = agentId;
  }
}

export class InvalidAgentDefinitionError extends AgentRegistryError {
  readonly issues: readonly z.ZodIssue[];

  constructor(message: string, issues: readonly z.ZodIssue[] = []) {
    super("INVALID_AGENT_DEFINITION", message);
    this.name = "InvalidAgentDefinitionError";
    this.issues = [...issues];
  }
}

/** Central in-memory registry for validated agent definitions. */
export class AgentRegistry {
  private readonly definitions = new Map<AgentId, AgentDefinition>();

  register(definition: AgentDefinitionInput): AgentDefinition {
    const validation = AgentDefinitionSchema.safeParse(definition);
    if (!validation.success) {
      throw new InvalidAgentDefinitionError(
        `Invalid agent definition: ${validation.error.issues
          .map((issue) => issue.message)
          .join("; ")}`,
        validation.error.issues,
      );
    }

    const normalized = validation.data;
    if (this.definitions.has(normalized.id)) {
      throw new DuplicateAgentError(normalized.id);
    }

    this.definitions.set(normalized.id, this.copy(normalized));
    return this.get(normalized.id);
  }

  get(agentId: AgentId): AgentDefinition {
    const existing = this.definitions.get(agentId);
    if (!existing) {
      throw new AgentNotFoundError(agentId);
    }
    return this.copy(existing);
  }

  getAll(): readonly AgentDefinition[] {
    return Array.from(this.definitions.values(), (definition) =>
      this.copy(definition));
  }

  findByRole(role: AgentRole): readonly AgentDefinition[] {
    return this.getAll().filter((definition) => definition.role === role);
  }

  findByCapability(capability: string): readonly AgentDefinition[] {
    const normalized = capability.trim();
    if (!normalized) return [];
    return this.getAll().filter((definition) =>
      definition.capabilities.includes(normalized));
  }

  has(agentId: AgentId): boolean {
    return this.definitions.has(agentId);
  }

  unregister(agentId: AgentId): boolean {
    return this.definitions.delete(agentId);
  }

  private copy(definition: AgentDefinition): AgentDefinition {
    return AgentDefinitionSchema.parse(definition);
  }
}
