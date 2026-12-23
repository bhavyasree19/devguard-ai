import { beforeEach, describe, expect, it, vi } from "vitest";

const omegaSdkMocks = vi.hoisted(() => ({
  agent: vi.fn((options: Record<string, unknown>) => ({ spec: options, tools: [] })),
  runAgent: vi.fn(),
}));

const omegaCoreMocks = vi.hoisted(() => ({
  createOllamaChatProvider: vi.fn((options: { id?: string; model: string }) => ({
    id: options.id ?? `ollama/${options.model}`,
    model: options.model,
    billingSource: "caller",
  })),
}));

vi.mock("@future-agi/omega-sdk", () => omegaSdkMocks);
vi.mock("@future-agi/omega-core", () => ({
  ...omegaCoreMocks,
  OLLAMA_DEFAULT_BASE_URL: "http://localhost:11434",
}));

import type { AgentExecutionBackendRequest } from "../../../src/orchestration/execution/agent-execution-backend";

const {
  OmegaAgentExecutionBackend,
  NonLocalOllamaBaseUrlError,
} = await import("../../../src/orchestration/execution/omega-agent-execution-backend");

function makeRequest(
  overrides: Partial<AgentExecutionBackendRequest> = {},
): AgentExecutionBackendRequest {
  return {
    workflowRunId: "run-1",
    stepId: "analyze",
    executionId: "exec-1",
    agentId: "analyst",
    correlationId: "corr-1",
    input: { task: "do it" },
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("OmegaAgentExecutionBackend", () => {
  beforeEach(() => {
    omegaSdkMocks.agent.mockClear();
    omegaSdkMocks.runAgent.mockReset();
    omegaCoreMocks.createOllamaChatProvider.mockClear();
  });

  it("constructs exactly one local Ollama provider pinned to the given model, with no credentials", () => {
    new OmegaAgentExecutionBackend({ model: "qwen2.5-coder:7b" });

    expect(omegaCoreMocks.createOllamaChatProvider).toHaveBeenCalledTimes(1);
    const options = omegaCoreMocks.createOllamaChatProvider.mock.calls[0][0] as Record<string, unknown>;
    expect(options).toMatchObject({
      model: "qwen2.5-coder:7b",
      baseUrl: "http://localhost:11434",
      id: "ollama:qwen2.5-coder:7b",
    });
    expect(options.apiKey).toBeUndefined();
    expect(options.token).toBeUndefined();
  });

  it("rejects a non-local base URL at construction and never builds a provider", () => {
    expect(() => new OmegaAgentExecutionBackend({ baseUrl: "https://api.openai.com" }))
      .toThrow(NonLocalOllamaBaseUrlError);
    expect(omegaCoreMocks.createOllamaChatProvider).not.toHaveBeenCalled();
  });

  it("rejects a remote-looking loopback-impersonation URL that fails to parse", () => {
    expect(() => new OmegaAgentExecutionBackend({ baseUrl: "not a url" }))
      .toThrow(NonLocalOllamaBaseUrlError);
  });

  it("1. defines the Omega agent with the request's agent ID and the pinned local model", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: "ok", traceId: "t-1", usage: {}, toolResults: [] });
    const backend = new OmegaAgentExecutionBackend();

    await backend.execute(makeRequest({ agentId: "reviewer" }));

    expect(omegaSdkMocks.agent).toHaveBeenCalledWith(expect.objectContaining({
      id: "reviewer",
      name: "reviewer",
      model: "ollama:qwen2.5-coder:7b",
    }));
  });

  it("2. converts a successful RunOutput into structured ExecutionJsonValue output, dropping provider internals", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: "analysis complete",
      traceId: "trace-123",
      usage: { inputTokens: 10, outputTokens: 5 },
      toolResults: [{ name: "x" }],
      messages: [{ role: "system", content: "secret system prompt" }],
    });
    const backend = new OmegaAgentExecutionBackend();

    const result = await backend.execute(makeRequest());

    expect(result).toEqual({
      outcome: "succeeded",
      output: {
        content: "analysis complete",
        traceId: "trace-123",
        usage: { inputTokens: 10, outputTokens: 5 },
        toolResultCount: 1,
      },
    });
  });

  it("3. always routes through the pinned local provider regardless of what providerFromModel is asked to resolve", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: "ok" });
    const backend = new OmegaAgentExecutionBackend();

    await backend.execute(makeRequest());

    const runOptions = omegaSdkMocks.runAgent.mock.calls[0][2] as {
      providers: unknown[];
      providerFromModel: (model: string) => unknown;
    };
    const localProvider = omegaCoreMocks.createOllamaChatProvider.mock.results[0].value;
    expect(runOptions.providers).toEqual([localProvider]);
    expect(runOptions.providerFromModel("anthropic:claude-sonnet-4-6")).toBe(localProvider);
    expect(runOptions.providerFromModel("openai:gpt-4o")).toBe(localProvider);
    expect(runOptions.providerFromModel("github_copilot:default")).toBe(localProvider);
  });

  it("4. an aborted signal is reported as an unconfirmed abort, never a false success", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled"));
    omegaSdkMocks.runAgent.mockImplementation(
      async (_agent: unknown, _input: unknown, options: { run: { signal: AbortSignal } }) => {
        if (options.run.signal.aborted) throw new Error("aborted");
        return { content: "ok" };
      },
    );
    const backend = new OmegaAgentExecutionBackend();

    const result = await backend.execute(makeRequest({ signal: controller.signal }));

    expect(result.outcome).toBe("aborted");
    if (result.outcome !== "aborted") throw new Error("unreachable");
    expect(result.confirmed).toBe(false);
    expect(result.reason).toMatch(/not confirmed/i);
  });

  it("5. an Omega/provider failure unrelated to abort maps to a typed failed outcome", async () => {
    omegaSdkMocks.runAgent.mockRejectedValue(
      new Error("Model provider ollama failed: 500 Internal Server Error"),
    );
    const backend = new OmegaAgentExecutionBackend();

    const result = await backend.execute(makeRequest());

    expect(result).toEqual({
      outcome: "failed",
      error: {
        code: "OMEGA_PROVIDER_ERROR",
        message: "Model provider ollama failed: 500 Internal Server Error",
      },
    });
  });

  it("6. malformed RunOutput (missing content) is reported as failed, never as a false success", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: undefined });
    const backend = new OmegaAgentExecutionBackend();

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("MALFORMED_OMEGA_OUTPUT");
  });

  it("7. propagates correlation, execution, workflow and step identity into Omega's run options", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: "ok" });
    const backend = new OmegaAgentExecutionBackend();

    await backend.execute(makeRequest({
      workflowRunId: "run-77", stepId: "verify", executionId: "exec-99", correlationId: "corr-55",
    }));

    const runOptions = omegaSdkMocks.runAgent.mock.calls[0][2] as {
      run: { sessionId: string; metadata: Record<string, unknown> };
    };
    expect(runOptions.run.sessionId).toBe("corr-55");
    expect(runOptions.run.metadata).toEqual({
      workflowRunId: "run-77", stepId: "verify", executionId: "exec-99",
    });
  });
});
