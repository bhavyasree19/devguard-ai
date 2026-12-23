import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentExecutionBackendRequest } from "../../../src/orchestration/execution/agent-execution-backend";

const omegaMocks = vi.hoisted(() => ({
  agent: vi.fn((options: Record<string, unknown>) => ({ spec: options, tools: options.tools ?? [] })),
  runJson: vi.fn(),
}));

vi.mock("@future-agi/omega-sdk", async () => {
  const actual = await vi.importActual<typeof import("@future-agi/omega-sdk")>("@future-agi/omega-sdk");
  return {
    ...actual,
    agent: omegaMocks.agent,
    createOmega: vi.fn(() => ({ runJson: omegaMocks.runJson })),
  };
});

const { SecurityAnalystBackend } = await import(
  "../../../src/orchestration/execution/security-analyst-backend"
);

function write(root: string, relativePath: string, content: string): void {
  const fullPath = join(root, ...relativePath.split("/"));
  mkdirSync(join(fullPath, ".."), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function request(input: Record<string, unknown>): AgentExecutionBackendRequest {
  return {
    workflowRunId: "run-1",
    stepId: "security",
    executionId: "security-1",
    agentId: "security-red-team",
    correlationId: "corr-1",
    input: input as never,
    signal: new AbortController().signal,
  };
}

function contribution(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    analysisId: "security-1",
    findings: [],
    evidenceReferences: ["eval("],
    confidence: 0.8,
    ...overrides,
  };
}

describe("SecurityAnalystBackend", () => {
  let root: string;

  beforeEach(() => {
    omegaMocks.runJson.mockReset();
    omegaMocks.agent.mockClear();
    root = mkdtempSync(join(tmpdir(), "devguard-security-backend-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("accepts valid grounded analysis", async () => {
    write(root, "src/a.ts", "eval(userInput);\n");
    omegaMocks.runJson.mockResolvedValue({ json: contribution({
      findings: [{
        findingId: "f-1",
        severity: "High",
        category: "Injection",
        affectedFile: "src/a.ts",
        evidenceSnippet: "eval(userInput);",
        lineNumber: 1,
        explanation: "Dynamic evaluation may execute attacker-influenced input.",
        attackPreconditions: ["Attacker controls userInput."],
        potentialImpact: "Arbitrary code execution.",
        remediation: "Remove eval and use a safe parser.",
        confidence: 0.9,
      }],
    }) });
    const backend = new SecurityAnalystBackend({ repositoryRoot: root });
    const result = await backend.execute(request({ scannedFilePaths: ["src/a.ts"] }));
    expect(result.outcome).toBe("succeeded");
  });

  it("rejects invalid severity and category values", async () => {
    write(root, "src/a.ts", "eval(userInput);\n");
    omegaMocks.runJson.mockResolvedValue({ json: contribution({
      findings: [{
        findingId: "f-1",
        severity: "Severe",
        category: "Unknown",
        affectedFile: "src/a.ts",
        evidenceSnippet: "eval(userInput);",
        lineNumber: 1,
        explanation: "test",
        attackPreconditions: [],
        potentialImpact: "test",
        remediation: "test",
        confidence: 0.5,
      }],
    }) });
    const backend = new SecurityAnalystBackend({ repositoryRoot: root });
    const result = await backend.execute(request({ scannedFilePaths: ["src/a.ts"] }));
    expect(result.outcome).toBe("failed");
  });

  it("rejects invalid file references", async () => {
    write(root, "src/a.ts", "eval(userInput);\n");
    omegaMocks.runJson.mockResolvedValue({ json: contribution({
      findings: [{
        findingId: "f-1", severity: "High", category: "Injection",
        affectedFile: "src/missing.ts", evidenceSnippet: "eval(userInput);", lineNumber: 1,
        explanation: "test", attackPreconditions: [], potentialImpact: "test", remediation: "test", confidence: 0.5,
      }],
    }) });
    const backend = new SecurityAnalystBackend({ repositoryRoot: root });
    const result = await backend.execute(request({ scannedFilePaths: ["src/a.ts"] }));
    expect(result).toMatchObject({ outcome: "failed", error: { code: "HALLUCINATED_FILE_REFERENCE" } });
  });

  it("rejects repository boundary violations", async () => {
    const backend = new SecurityAnalystBackend({ repositoryRoot: root });
    const result = await backend.execute(request({ scannedFilePaths: ["../outside.ts"] }));
    expect(result).toMatchObject({ outcome: "failed", error: { code: "REPOSITORY_SCAN_FAILED" } });
  });

  it("rejects evidence snippets not present in scanned content", async () => {
    write(root, "src/a.ts", "eval(userInput);\n");
    omegaMocks.runJson.mockResolvedValue({ json: contribution({
      findings: [{
        findingId: "f-1", severity: "High", category: "Injection",
        affectedFile: "src/a.ts", evidenceSnippet: "not present", lineNumber: 1,
        explanation: "test", attackPreconditions: [], potentialImpact: "test", remediation: "test", confidence: 0.5,
      }],
    }) });
    const backend = new SecurityAnalystBackend({ repositoryRoot: root });
    const result = await backend.execute(request({ scannedFilePaths: ["src/a.ts"] }));
    expect(result).toMatchObject({ outcome: "failed", error: { code: "UNGROUNDED_EVIDENCE" } });
  });

  it("redacts secret-shaped input and output", async () => {
    write(root, "src/a.ts", "const password = \"short-placeholder\";\n");
    omegaMocks.runJson.mockResolvedValue({ json: contribution({
      findings: [{
        findingId: "f-1", severity: "Low", category: "Secrets",
        affectedFile: "src/a.ts", evidenceSnippet: "const ***REDACTED***;", lineNumber: 1,
        explanation: "A secret assignment pattern is present.", attackPreconditions: [], potentialImpact: "test", remediation: "test", confidence: 0.5,
      }],
      evidenceReferences: ["***REDACTED***"],
    }) });
    const backend = new SecurityAnalystBackend({ repositoryRoot: root });
    const result = await backend.execute(request({ scannedFilePaths: ["src/a.ts"] }));
    expect(result.outcome).toBe("succeeded");
  });

  it("includes supplied dependency audit evidence", async () => {
    write(root, "src/a.ts", "export const a = 1;\n");
    omegaMocks.runJson.mockResolvedValue({ json: contribution({ evidenceReferences: ["export const"] }) });
    const backend = new SecurityAnalystBackend({ repositoryRoot: root });
    const result = await backend.execute(request({
      scannedFilePaths: ["src/a.ts"],
      dependencyAuditJson: JSON.stringify({
        vulnerabilities: { exampleDependency: { severity: "high", via: ["advisory"] } },
      }),
    }));
    expect(result.outcome).toBe("succeeded");
  });

  it("reports Omega/provider backend failures", async () => {
    write(root, "src/a.ts", "export const a = 1;\n");
    omegaMocks.runJson.mockRejectedValue(new Error("provider unavailable"));
    const backend = new SecurityAnalystBackend({ repositoryRoot: root });
    const result = await backend.execute(request({ scannedFilePaths: ["src/a.ts"] }));
    expect(result).toMatchObject({ outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR" } });
  });
});
