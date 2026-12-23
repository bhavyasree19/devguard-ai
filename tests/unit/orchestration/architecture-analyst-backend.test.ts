import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentExecutionBackendRequest } from "../../../src/orchestration/execution/agent-execution-backend";

const omegaSdkMocks = vi.hoisted(() => ({
  agent: vi.fn((options: Record<string, unknown>) => ({ spec: options, tools: options.tools ?? [] })),
  runAgent: vi.fn(),
}));

vi.mock("@future-agi/omega-sdk", async () => {
  const actual = await vi.importActual<typeof import("@future-agi/omega-sdk")>("@future-agi/omega-sdk");
  return { ...actual, agent: omegaSdkMocks.agent, runAgent: omegaSdkMocks.runAgent };
});

const { ArchitectureAnalystBackend, NonLocalOllamaBaseUrlError } = await import(
  "../../../src/orchestration/execution/architecture-analyst-backend"
);

function write(root: string, relativePath: string, content: string): void {
  const fullPath = join(root, ...relativePath.split("/"));
  mkdirSync(join(fullPath, ".."), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function validContributionJson(requirementId: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    requirementId,
    regressionRisks: [{ moduleId: "src/billing.ts", reason: "Core billing logic change.", severity: "high" }],
    recommendedValidationSteps: ["Run the billing unit test suite."],
    narrativeSummary: "Billing module is directly impacted by this requirement.",
    confidence: 0.75,
    evidenceReferences: ["billing"],
    ...overrides,
  });
}

function makeRequest(overrides: Partial<AgentExecutionBackendRequest> = {}): AgentExecutionBackendRequest {
  return {
    workflowRunId: "run-1", stepId: "analyze", executionId: "req-1", agentId: "architecture-impact-analyst",
    correlationId: "corr-1", input: "Fix a bug in billing where totals are wrong.", signal: new AbortController().signal,
    ...overrides,
  };
}

describe("ArchitectureAnalystBackend", () => {
  let root: string;

  beforeEach(() => {
    omegaSdkMocks.agent.mockClear();
    omegaSdkMocks.runAgent.mockReset();
    root = mkdtempSync(join(tmpdir(), "devguard-arch-backend-test-"));
    write(root, "src/billing.ts", "export const billing = 1;\n");
    write(root, "src/shipping.ts", "import './billing';\nexport const shipping = 1;\n");
    write(root, "tests/billing.test.ts", "import { billing } from '../src/billing';\n");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("rejects a non-local base URL at construction", () => {
    expect(() => new ArchitectureAnalystBackend({ repositoryRoot: root, baseUrl: "https://api.openai.com" }))
      .toThrow(NonLocalOllamaBaseUrlError);
  });

  it("1. a valid contribution succeeds end-to-end, merged with real deterministic facts", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validContributionJson("req-1") });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") throw new Error("unreachable");
    const output = result.output as Record<string, unknown>;
    expect(output.impactedFiles).toEqual(["src/billing.ts"]);
    // shipping.ts depends on billing.ts, so it's in the real blast radius (deterministic, not model-produced)
    expect(output.impactedModules).toEqual(expect.arrayContaining(["src/billing.ts", "src/shipping.ts"]));
    expect((output.discoveredModules as unknown[]).length).toBeGreaterThan(0);
    expect(output.regressionRisks).toEqual([{ moduleId: "src/billing.ts", reason: "Core billing logic change.", severity: "high" }]);
  });

  it("accepts a single Markdown-fenced contribution and still applies full validation", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: `\`\`\`json\n${validContributionJson("req-1")}\n\`\`\``,
    });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
  });

  it("2. rejects a hallucinated moduleId not present in the real discovered modules", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validContributionJson("req-1", {
        regressionRisks: [{ moduleId: "src/does-not-exist.ts", reason: "x", severity: "low" }],
      }),
    });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("HALLUCINATED_MODULE_REFERENCE");
  });

  it("rejects a moduleId with case, path, or whitespace differences instead of normalizing it", async () => {
    for (const moduleId of ["src/Billing.ts", "src/billing.tsx", " src/billing.ts "]) {
      omegaSdkMocks.runAgent.mockResolvedValue({
        content: validContributionJson("req-1", {
          regressionRisks: [{ moduleId, reason: "Core billing logic change.", severity: "high" }],
        }),
      });
      const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

      const result = await backend.execute(makeRequest());

      expect(result.outcome).toBe("failed");
      if (result.outcome !== "failed") throw new Error("unreachable");
      expect(result.error.code).toBe("HALLUCINATED_MODULE_REFERENCE");
    }
  });

  it("accepts an empty risk list and makes that requirement explicit when no modules are impacted", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validContributionJson("req-1", {
        regressionRisks: [],
        recommendedValidationSteps: ["Identify an explicit repository path before assigning module risk."],
        narrativeSummary: "No discovered modules are directly impacted by this requirement.",
        evidenceReferences: [],
      }),
    });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });
    const request = makeRequest({
      input: "Improve an unspecified capability without naming a repository path.",
    });

    const result = await backend.execute(request);

    expect(result.outcome).toBe("succeeded");
    const prompt = String(omegaSdkMocks.runAgent.mock.calls[0]?.[1]);
    expect(prompt).toContain("moduleId=\"src/billing.ts\"");
    expect(prompt).toContain("repositoryPath=\"src/billing.ts\"");
    expect(prompt).toContain("impacted=false");
    expect(prompt).toContain("regressionRisks must be []");
  });

  it("reproduces the retained camelCase hallucination when the deterministic impact list is empty", async () => {
    const requirement = "Validate a password reset token without throwing. " +
      "Return false for missing, non-string, blank, or invalid tokens. " +
      "Return false for non-finite expiry and current-time values. " +
      "Return true only when the token is valid and expiresAt is greater than now.";
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validContributionJson("req-1", {
        regressionRisks: Array.from({ length: 3 }, () => ({
          moduleId: "passwordResetTokenValidator",
          reason: "The token validation behavior may regress.",
          severity: "high",
        })),
        evidenceReferences: [requirement],
      }),
    });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest({ input: requirement }));

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("HALLUCINATED_MODULE_REFERENCE");
    expect(result.error.message).toContain("passwordResetTokenValidator");
    const prompt = String(omegaSdkMocks.runAgent.mock.calls[0]?.[1]);
    expect(prompt).toContain("moduleId=\"src/billing.ts\"");
    expect(prompt).toContain("(none; regressionRisks must be [])");
  });

  it("rejects an otherwise valid graph module that was excluded by deterministic catalog filtering", async () => {
    for (let index = 0; index < 500; index += 1) {
      write(root, `src/module-${String(index).padStart(3, "0")}.ts`, "export const value = 1;\n");
    }
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validContributionJson("req-1", {
        regressionRisks: [{
          moduleId: "src/module-000.ts",
          reason: "This module is outside the deterministic impact set.",
          severity: "low",
        }],
        evidenceReferences: ["src/module-499.ts"],
      }),
    });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest({
      input: "Review src/module-499.ts for regression risk.",
    }));

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("HALLUCINATED_MODULE_REFERENCE");
    const prompt = String(omegaSdkMocks.runAgent.mock.calls[0]?.[1]);
    expect(prompt).toContain("deterministically filtered to the complete computed impacted-module set");
    expect(prompt).toContain("moduleId=\"src/module-499.ts\"");
    expect(prompt).not.toContain("moduleId=\"src/module-000.ts\"");
  });

  it("fails explicitly rather than truncating an oversized impacted-module catalog", async () => {
    const paths: string[] = [];
    for (let index = 0; index < 500; index += 1) {
      const path = `src/module-${String(index).padStart(3, "0")}.ts`;
      paths.push(path);
      write(root, path, "export const value = 1;\n");
    }
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest({ input: `Review ${paths.join(" ")}.` }));

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("MODULE_CONTEXT_TOO_LARGE");
    expect(omegaSdkMocks.runAgent).not.toHaveBeenCalled();
  });

  it("rejects duplicate identical risk entries deterministically", async () => {
    const risk = { moduleId: "src/billing.ts", reason: "Core billing logic change.", severity: "high" };
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validContributionJson("req-1", { regressionRisks: [risk, risk] }),
    });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("DUPLICATE_MODULE_REFERENCE");
  });

  it("3. rejects ungrounded evidenceReferences, never invented facts", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validContributionJson("req-1", { evidenceReferences: ["the payment gateway must support cryptocurrency"] }),
    });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("UNGROUNDED_EVIDENCE");
  });

  it("4. rejects a requirementId mismatch", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validContributionJson("wrong-id") });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("REQUIREMENT_ID_MISMATCH");
  });

  it("5. malformed (non-JSON) model narration is reported as failure", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: "I believe billing.ts is the main risk here." });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("MALFORMED_ANALYSIS_JSON");
  });

  it("rejects malformed JSON without attempting to repair it", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: "{\"requirementId\":\"req-1\"," });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("MALFORMED_ANALYSIS_JSON");
  });

  it("6. a repository scan failure (nonexistent root) is reported as failed, never silently empty", async () => {
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: join(root, "does-not-exist") });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("REPOSITORY_SCAN_FAILED");
    expect(omegaSdkMocks.runAgent).not.toHaveBeenCalled();
  });

  it("7. a provider failure unrelated to abort is reported as failed", async () => {
    omegaSdkMocks.runAgent.mockRejectedValue(new Error("model provider failed: 500"));
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest());

    expect(result).toEqual({ outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: "model provider failed: 500" } });
  });

  it("8. an already-aborted signal is reported as a confirmed abort before any model call", async () => {
    const controller = new AbortController();
    controller.abort();
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest({ signal: controller.signal }));

    expect(result.outcome).toBe("aborted");
    if (result.outcome !== "aborted") throw new Error("unreachable");
    expect(result.confirmed).toBe(true);
    expect(omegaSdkMocks.runAgent).not.toHaveBeenCalled();
  });

  it("9. related tests and untested modules are computed deterministically, never from the model", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validContributionJson("req-1") });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") throw new Error("unreachable");
    const output = result.output as Record<string, unknown>;
    expect(output.relatedTests).toEqual([{ testId: "tests/billing.test.ts", moduleIds: ["src/billing.ts"] }]);
    expect(output.untestedModules).toEqual(["src/shipping.ts"]);
  });

  it("10. registers an explicitly empty tool list and no sandbox beyond 'none'", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validContributionJson("req-1") });
    const backend = new ArchitectureAnalystBackend({ repositoryRoot: root });

    await backend.execute(makeRequest());

    const agentCallArgs = omegaSdkMocks.agent.mock.calls[0][0] as { tools: unknown[]; sandbox: { mode: string } };
    expect(agentCallArgs.tools).toEqual([]);
    expect(agentCallArgs.sandbox.mode).toBe("none");
  });
});
