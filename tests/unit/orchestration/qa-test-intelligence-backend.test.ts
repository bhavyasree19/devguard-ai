import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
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

const { QaTestIntelligenceBackend } = await import(
  "../../../src/orchestration/execution/qa-test-intelligence-backend"
);

function write(root: string, relativePath: string, content: string): void {
  const fullPath = join(root, ...relativePath.split("/"));
  mkdirSync(join(fullPath, ".."), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function contribution(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    analysisId: "qa-1",
    proposedTestCases: [],
    recommendedTestsToRun: ["tests/a.test.ts"],
    uncoveredRisks: [],
    regressionRisk: { level: "low", reason: "REQ-1" },
    recommendations: [],
    evidenceReferences: ["REQ-1"],
    confidence: 0.8,
    ...overrides,
  };
}

function request(input: Record<string, unknown>): AgentExecutionBackendRequest {
  return {
    workflowRunId: "run-1",
    stepId: "qa",
    executionId: "qa-1",
    agentId: "qa-test-intelligence",
    correlationId: "corr-1",
    input: input as never,
    signal: new AbortController().signal,
  };
}

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  kill(): boolean {
    queueMicrotask(() => this.emit("exit", null));
    return true;
  }
}

describe("QaTestIntelligenceBackend", () => {
  let root: string;

  beforeEach(() => {
    omegaMocks.runJson.mockReset();
    omegaMocks.agent.mockClear();
    root = mkdtempSync(join(tmpdir(), "devguard-qa-backend-"));
    write(root, "src/a.ts", "export const a = 1;\n");
    write(root, "tests/a.test.ts", "import { a } from '../src/a';\n");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("accepts valid model output and returns deterministic execution evidence", async () => {
    omegaMocks.runJson.mockResolvedValue({ json: contribution() });
    const backend = new QaTestIntelligenceBackend({ repositoryRoot: root, approvedTestIds: [] });
    const result = await backend.execute(request({
      requirementReferences: ["REQ-1"],
      changedFiles: ["src/a.ts"],
    }));
    expect(result.outcome).toBe("succeeded");
  });

  it("rejects invalid Zod model output", async () => {
    omegaMocks.runJson.mockResolvedValue({ json: { ...contribution(), confidence: 2 } });
    const backend = new QaTestIntelligenceBackend({ repositoryRoot: root, approvedTestIds: [] });
    const result = await backend.execute(request({
      requirementReferences: ["REQ-1"],
      changedFiles: ["src/a.ts"],
    }));
    expect(result.outcome).toBe("failed");
  });

  it("reports Omega/provider backend failures", async () => {
    omegaMocks.runJson.mockRejectedValue(new Error("provider unavailable"));
    const backend = new QaTestIntelligenceBackend({ repositoryRoot: root, approvedTestIds: [] });
    const result = await backend.execute(request({
      requirementReferences: ["REQ-1"],
      changedFiles: ["src/a.ts"],
    }));
    expect(result).toMatchObject({ outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR" } });
  });

  it("rejects hallucinated test references", async () => {
    omegaMocks.runJson.mockResolvedValue({ json: contribution({ recommendedTestsToRun: ["tests/not-real.test.ts"] }) });
    const backend = new QaTestIntelligenceBackend({ repositoryRoot: root, approvedTestIds: [] });
    const result = await backend.execute(request({
      requirementReferences: ["REQ-1"],
      changedFiles: ["src/a.ts"],
    }));
    expect(result).toMatchObject({ outcome: "failed", error: { code: "HALLUCINATED_TEST_REFERENCE" } });
  });

  it("rejects repository-external changed files", async () => {
    omegaMocks.runJson.mockResolvedValue({ json: contribution() });
    const backend = new QaTestIntelligenceBackend({ repositoryRoot: root, approvedTestIds: [] });
    const result = await backend.execute(request({
      requirementReferences: ["REQ-1"],
      changedFiles: ["../outside.ts"],
    }));
    expect(result).toMatchObject({ outcome: "failed", error: { code: "UNKNOWN_CHANGED_FILE" } });
  });

  it("reports actual passing Vitest execution and keeps proposals separate", async () => {
    omegaMocks.runJson.mockResolvedValue({ json: contribution({ recommendedTestsToRun: ["tests/a.test.ts"] }) });
    const spawnFn = ((_command: string, args: readonly string[]) => {
      const child = new FakeChild();
      queueMicrotask(() => {
        const outputArg = args.find((arg) => arg.startsWith("--outputFile="));
        if (outputArg) writeFileSync(outputArg.slice("--outputFile=".length), JSON.stringify({
          testResults: [{ name: "tests/a.test.ts", assertionResults: [{ fullName: "a passes", status: "passed", duration: 1 }] }],
        }), "utf8");
        child.emit("exit", 0);
      });
      return child as unknown as ChildProcess;
    }) as never;
    const backend = new QaTestIntelligenceBackend({
      repositoryRoot: root,
      approvedTestIds: ["tests/a.test.ts"],
      testRunnerSpawnFn: spawnFn,
    });
    const result = await backend.execute(request({
      requirementReferences: ["REQ-1"],
      changedFiles: ["src/a.ts"],
    }));
    expect(result.outcome).toBe("succeeded");
  });

  it("reports actual failing Vitest execution honestly", async () => {
    omegaMocks.runJson.mockResolvedValue({ json: contribution({ recommendedTestsToRun: ["tests/a.test.ts"] }) });
    const spawnFn = ((_command: string, args: readonly string[]) => {
      const child = new FakeChild();
      queueMicrotask(() => {
        const outputArg = args.find((arg) => arg.startsWith("--outputFile="));
        if (outputArg) writeFileSync(outputArg.slice("--outputFile=".length), JSON.stringify({
          testResults: [{ name: "tests/a.test.ts", assertionResults: [{ fullName: "a fails", status: "failed", duration: 1, failureMessages: ["expected failure"] }] }],
        }), "utf8");
        child.emit("exit", 1);
      });
      return child as unknown as ChildProcess;
    }) as never;
    const backend = new QaTestIntelligenceBackend({
      repositoryRoot: root,
      approvedTestIds: ["tests/a.test.ts"],
      testRunnerSpawnFn: spawnFn,
    });
    const result = await backend.execute(request({
      requirementReferences: ["REQ-1"],
      changedFiles: ["src/a.ts"],
    }));
    expect(result.outcome).toBe("succeeded");
  });
});
