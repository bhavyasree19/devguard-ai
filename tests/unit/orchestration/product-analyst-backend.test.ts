import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentExecutionBackendRequest } from "../../../src/orchestration/execution/agent-execution-backend";

const omegaSdkMocks = vi.hoisted(() => ({
  agent: vi.fn((options: Record<string, unknown>) => ({ spec: options, tools: options.tools ?? [] })),
  runAgent: vi.fn(),
}));

vi.mock("@future-agi/omega-sdk", async () => {
  const actual = await vi.importActual<typeof import("@future-agi/omega-sdk")>("@future-agi/omega-sdk");
  return { ...actual, agent: omegaSdkMocks.agent, runAgent: omegaSdkMocks.runAgent };
});

const { ProductAnalystBackend, NonLocalOllamaBaseUrlError } = await import(
  "../../../src/orchestration/execution/product-analyst-backend"
);

const REQUIREMENT_TEXT = "Users need to reset their password via email. The link must expire quickly.";

function validAnalysisJson(requirementId: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    requirementId,
    summary: "Password reset via email.",
    functionalRequirements: ["Send a reset email with a one-time link."],
    nonFunctionalRequirements: ["The reset link must expire within 1 hour."],
    acceptanceCriteria: ["Given a valid email, a reset link is sent within 60 seconds."],
    ambiguities: [],
    assumptions: [],
    priority: "P1",
    severity: "high",
    dependencies: [],
    risks: [{ category: "security", description: "Reset tokens must be single-use." }],
    confidence: 0.8,
    evidenceReferences: ["reset their password via email"],
    ...overrides,
  });
}

function makeRequest(overrides: Partial<AgentExecutionBackendRequest> = {}): AgentExecutionBackendRequest {
  return {
    workflowRunId: "run-1", stepId: "analyze", executionId: "req-1", agentId: "product-analyst",
    correlationId: "corr-1", input: REQUIREMENT_TEXT, signal: new AbortController().signal,
    ...overrides,
  };
}

describe("ProductAnalystBackend", () => {
  beforeEach(() => {
    omegaSdkMocks.agent.mockClear();
    omegaSdkMocks.runAgent.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects a non-local base URL at construction", () => {
    expect(() => new ProductAnalystBackend({ baseUrl: "https://api.openai.com" })).toThrow(NonLocalOllamaBaseUrlError);
  });

  it("1. valid requirement analysis succeeds end-to-end", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validAnalysisJson("req-1") });
    const backend = new ProductAnalystBackend();

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") throw new Error("unreachable");
    const output = result.output as Record<string, unknown>;
    expect(output.priority).toBe("P1");
    expect(output.severity).toBe("high");
  });

  it("2. missing requirements are reported honestly via ambiguities, not invented", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validAnalysisJson("req-1", {
        functionalRequirements: [],
        ambiguities: ["No functional requirements could be identified from the text provided."],
      }),
    });
    const backend = new ProductAnalystBackend();

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") throw new Error("unreachable");
    const output = result.output as Record<string, unknown>;
    expect(output.functionalRequirements).toEqual([]);
    expect(output.ambiguities).toEqual(["No functional requirements could be identified from the text provided."]);
  });

  it("3. an invalid priority value is rejected", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validAnalysisJson("req-1", { priority: "URGENT" }) });
    const backend = new ProductAnalystBackend();

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("INVALID_ANALYSIS_SCHEMA");
  });

  it("4. an invalid severity value is rejected", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validAnalysisJson("req-1", { severity: "catastrophic" }) });
    const backend = new ProductAnalystBackend();

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("INVALID_ANALYSIS_SCHEMA");
  });

  it("5. malformed (non-JSON) model narration is reported as failure", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: "I think the password reset feature needs an email link." });
    const backend = new ProductAnalystBackend();

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("MALFORMED_ANALYSIS_JSON");
  });

  it("6. a single markdown-fenced JSON object is accepted", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: "```json\n" + validAnalysisJson("req-1") + "\n```" });
    const backend = new ProductAnalystBackend();

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
  });

  it("7. a requirementId mismatch is rejected", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validAnalysisJson("wrong-id") });
    const backend = new ProductAnalystBackend();

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("REQUIREMENT_ID_MISMATCH");
  });

  it("8. no invented facts: ungrounded evidenceReferences are rejected, never silently accepted", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validAnalysisJson("req-1", { evidenceReferences: ["the system must support biometric login"] }),
    });
    const backend = new ProductAnalystBackend();

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("UNGROUNDED_EVIDENCE");
  });

  it("9. a provider failure unrelated to abort is reported as failed", async () => {
    omegaSdkMocks.runAgent.mockRejectedValue(new Error("model provider failed: 500"));
    const backend = new ProductAnalystBackend();

    const result = await backend.execute(makeRequest());

    expect(result).toEqual({ outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: "model provider failed: 500" } });
  });

  it("10. an already-aborted signal is reported as an unconfirmed abort", async () => {
    const controller = new AbortController();
    controller.abort();
    omegaSdkMocks.runAgent.mockImplementation(async (_agent: unknown, _input: unknown, options: { run: { signal: AbortSignal } }) => {
      if (options.run.signal.aborted) throw new Error("aborted");
      return { content: validAnalysisJson("req-1") };
    });
    const backend = new ProductAnalystBackend();

    const result = await backend.execute(makeRequest({ signal: controller.signal }));

    expect(result.outcome).toBe("aborted");
    if (result.outcome !== "aborted") throw new Error("unreachable");
    expect(result.confirmed).toBe(false);
  });

  it("11. registers an explicitly empty tool list and no sandbox beyond 'none'", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validAnalysisJson("req-1") });
    const backend = new ProductAnalystBackend();

    await backend.execute(makeRequest());

    const agentCallArgs = omegaSdkMocks.agent.mock.calls[0][0] as { tools: unknown[]; sandbox: { mode: string } };
    expect(agentCallArgs.tools).toEqual([]);
    expect(agentCallArgs.sandbox.mode).toBe("none");
  });

  it("12. always routes the model through the pinned local provider", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validAnalysisJson("req-1") });
    const backend = new ProductAnalystBackend();

    await backend.execute(makeRequest());

    const runOptions = omegaSdkMocks.runAgent.mock.calls[0][2] as { providers: unknown[]; providerFromModel: (model: string) => unknown };
    expect(runOptions.providers).toHaveLength(1);
    expect(runOptions.providerFromModel("anthropic:claude-sonnet-4-6")).toBe(runOptions.providers[0]);
  });
});
