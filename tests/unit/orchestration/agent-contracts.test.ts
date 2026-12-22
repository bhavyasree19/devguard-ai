import { describe, expect, it } from "vitest";
import {
  AgentDefinitionSchema,
  AgentExecutionRecordSchema,
  AgentInputSchema,
  AgentOutputSchema,
  AgentRoleSchema,
} from "../../../src/orchestration/contracts/agent";

describe("agent contracts", () => {
  it("accepts valid agent definitions and runtime envelopes", () => {
    const definition = AgentDefinitionSchema.parse({
      id: "product-analyst",
      role: "Product Analyst",
      version: "1.0.0",
      description: "Analyzes product requirements.",
      inputSchemaId: "product.requirements.input",
      outputSchemaId: "product.requirements.output",
      executionPolicy: { timeoutMs: 30_000, maxAttempts: 2 },
      enabled: true,
    });

    expect(AgentRoleSchema.options).toHaveLength(10);
    expect(AgentInputSchema.parse({
      correlationId: "corr-1",
      payload: { requirement: "Authenticate users" },
    }).payload.requirement).toBe("Authenticate users");
    expect(AgentOutputSchema.parse({ success: true, data: { result: "ok" } }).success).toBe(true);
    expect(AgentExecutionRecordSchema.parse({
      id: "execution-1",
      agentId: definition.id,
      workflowRunId: "run-1",
      stepId: "analyze",
      executionId: "execution-1",
      correlationId: "corr-1",
      role: definition.role,
      status: "succeeded",
      attempt: 1,
      input: { correlationId: "corr-1", payload: {} },
      output: { success: true, data: { result: "ok" } },
      startedAt: "2026-12-21T10:00:00Z",
      completedAt: "2026-12-21T10:00:01Z",
    }).status).toBe("succeeded");
  });

  it("rejects an unsupported role", () => {
    expect(AgentRoleSchema.safeParse("Unknown Role").success).toBe(false);
  });

  it("rejects missing required definition fields", () => {
    expect(AgentDefinitionSchema.safeParse({
      id: "developer",
      role: "Developer",
      version: "1.0.0",
    }).success).toBe(false);
  });

  it("rejects invalid execution policy values", () => {
    expect(AgentDefinitionSchema.safeParse({
      id: "developer",
      role: "Developer",
      version: "1.0.0",
      description: "Implements changes.",
      inputSchemaId: "developer.input",
      outputSchemaId: "developer.output",
      executionPolicy: { timeoutMs: 0, maxAttempts: 1 },
      enabled: true,
    }).success).toBe(false);
  });

  it("requires status-specific execution information", () => {
    const base = {
      id: "execution-status",
      agentId: "developer",
      workflowRunId: "run-1",
      stepId: "implement",
      executionId: "execution-status",
      correlationId: "corr-status",
      role: "Developer" as const,
      attempt: 1,
      input: { correlationId: "corr-status", payload: {} },
      startedAt: "2026-12-21T10:00:00Z",
    };

    expect(AgentExecutionRecordSchema.safeParse({
      ...base,
      status: "succeeded",
      completedAt: "2026-12-21T10:00:01Z",
    }).success).toBe(false);

    expect(AgentExecutionRecordSchema.safeParse({
      ...base,
      status: "failed",
      completedAt: "2026-12-21T10:00:01Z",
    }).success).toBe(false);

    expect(AgentExecutionRecordSchema.safeParse({
      ...base,
      status: "running",
      completedAt: "2026-12-21T10:00:01Z",
    }).success).toBe(false);

    expect(AgentExecutionRecordSchema.safeParse({
      ...base,
      status: "cancelled",
      completedAt: "2026-12-21T10:00:01Z",
    }).success).toBe(false);

    expect(AgentExecutionRecordSchema.safeParse({
      ...base,
      status: "cancelled",
      completedAt: "2026-12-21T10:00:01Z",
      cancellationReason: "User cancelled",
    }).success).toBe(true);
  });

  it("rejects completed execution timestamps before start", () => {
    expect(AgentExecutionRecordSchema.safeParse({
      id: "execution-time",
      agentId: "developer",
      workflowRunId: "run-1",
      stepId: "implement",
      executionId: "execution-time",
      correlationId: "corr-time",
      role: "Developer",
      status: "succeeded",
      attempt: 1,
      input: { correlationId: "corr-time", payload: {} },
      output: { success: true },
      startedAt: "2026-12-21T10:00:00Z",
      completedAt: "2026-12-21T09:59:59Z",
    }).success).toBe(false);
  });
});
