import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const { StructuredEditCodingBackend } = await import(
  "../../../src/orchestration/execution/structured-edit-coding-backend"
);

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

/** Normalizes CRLF to LF; this git installation has core.autocrlf enabled, which is an environment artifact. */
function readTextNormalized(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

function makeRequest(overrides: Partial<AgentExecutionBackendRequest> = {}): AgentExecutionBackendRequest {
  return {
    workflowRunId: "run-1", stepId: "fix", executionId: "exec-1", agentId: "developer",
    correlationId: "corr-1", input: "Fix the bug in math.js.", signal: new AbortController().signal,
    ...overrides,
  };
}

/**
 * This suite runs the FULL structured-edit pipeline — model-output parsing,
 * validateStructuredEditProposal, buildCombinedUnifiedDiff, and the real,
 * unmodified PatchExecutor — against a real, disposable git repository.
 * Only Omega's agent()/runAgent() are mocked (to make the model's "reply"
 * deterministic); every git invocation is the real `git` binary. This is
 * exactly the discipline that caught the trailing-newline-in-patch-file
 * quirk in Stage 4.6.5 and the "\ No newline" parser bug earlier in this
 * stage — asserting against our own parser alone is not sufficient.
 */
describe("StructuredEditCodingBackend — real disposable git repositories", () => {
  let root: string;
  let repoDir: string;
  let worktreeDir: string;

  beforeEach(() => {
    omegaSdkMocks.agent.mockClear();
    omegaSdkMocks.runAgent.mockReset();

    root = mkdtempSync(join(tmpdir(), "devguard-structured-edit-integration-"));
    repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    git(["init", "-q", "-b", "trunk"], repoDir);
    git(["config", "user.email", "test@example.com"], repoDir);
    git(["config", "user.name", "Test"], repoDir);
    writeFileSync(join(repoDir, "math.js"), "function add(a, b) {\n  return a - b;\n}\n", "utf8");
    git(["add", "math.js"], repoDir);
    git(["commit", "-q", "-m", "init"], repoDir);

    worktreeDir = join(root, "worktree");
    git(["worktree", "add", "-b", "feature/fix-add", worktreeDir, "trunk"], repoDir);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("applies a real structured replacement, verified via real git diff", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: JSON.stringify({
        taskId: "exec-1",
        edits: [{ path: "math.js", operation: "replace", oldText: "return a - b;", newText: "return a + b;" }],
        explanation: "Fixed the subtraction bug: add should add, not subtract.",
      }),
    });
    const backend = new StructuredEditCodingBackend({ workspaceRoot: worktreeDir, approvedPaths: ["math.js"] });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") throw new Error("unreachable");
    const output = result.output as Record<string, unknown>;
    expect(output.actualChangedFiles).toEqual(["math.js"]);
    expect(output.patchApplied).toBe(true);

    expect(readTextNormalized(join(worktreeDir, "math.js"))).toBe("function add(a, b) {\n  return a + b;\n}\n");
    const realDiff = git(["diff", "--", "math.js"], worktreeDir);
    expect(realDiff).toContain("-  return a - b;");
    expect(realDiff).toContain("+  return a + b;");
    expect(git(["status", "--porcelain"], worktreeDir).replace(/\r?\n$/, "")).toBe(" M math.js");
  });

  it("never commits or pushes: history and remotes are untouched by a successful apply", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: JSON.stringify({
        taskId: "exec-1",
        edits: [{ path: "math.js", operation: "replace", oldText: "return a - b;", newText: "return a + b;" }],
        explanation: "Fix.",
      }),
    });
    const beforeLog = git(["log", "--oneline", "feature/fix-add"], worktreeDir).trim();
    const backend = new StructuredEditCodingBackend({ workspaceRoot: worktreeDir, approvedPaths: ["math.js"] });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
    expect(git(["log", "--oneline", "feature/fix-add"], worktreeDir).trim()).toBe(beforeLog);
    expect(git(["remote"], worktreeDir).trim()).toBe("");
  });

  it("rejects a stale replacement whose oldText no longer matches the real file, with zero filesystem effect", async () => {
    writeFileSync(join(worktreeDir, "math.js"), "function add(a, b) {\n  return 0;\n}\n", "utf8");
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: JSON.stringify({
        taskId: "exec-1",
        edits: [{ path: "math.js", operation: "replace", oldText: "return a - b;", newText: "return a + b;" }],
        explanation: "Fix.",
      }),
    });
    const backend = new StructuredEditCodingBackend({ workspaceRoot: worktreeDir, approvedPaths: ["math.js"] });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("MISSING_OLD_TEXT_MATCH");
    expect(readFileSync(join(worktreeDir, "math.js"), "utf8")).toBe("function add(a, b) {\n  return 0;\n}\n");
    // " M math.js" here reflects only this test's own setup write (the pre-existing
    // divergence from the committed version) — never a side effect of the failed validation.
    expect(git(["status", "--porcelain"], worktreeDir).trim()).toBe("M math.js");
  });

  it("applies a real replacement at end-of-file with no trailing newline", async () => {
    writeFileSync(join(worktreeDir, "no-newline.txt"), "first\nsecond", "utf8");
    git(["add", "no-newline.txt"], worktreeDir);
    git(["commit", "-q", "-m", "add no-newline file"], worktreeDir);

    omegaSdkMocks.runAgent.mockResolvedValue({
      content: JSON.stringify({
        taskId: "exec-1",
        edits: [{ path: "no-newline.txt", operation: "replace", oldText: "second", newText: "SECOND" }],
        explanation: "Fix.",
      }),
    });
    const backend = new StructuredEditCodingBackend({ workspaceRoot: worktreeDir, approvedPaths: ["no-newline.txt"] });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") throw new Error("unreachable");
    expect(readTextNormalized(join(worktreeDir, "no-newline.txt"))).toBe("first\nSECOND");
  });
});
