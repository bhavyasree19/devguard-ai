import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitExecFn } from "../../../src/orchestration/execution/patch-executor";
import { NotAnIsolatedWorktreeError } from "../../../src/orchestration/execution/worktree-safety";
import type { AgentExecutionBackendRequest } from "../../../src/orchestration/execution/agent-execution-backend";

const omegaSdkMocks = vi.hoisted(() => ({
  agent: vi.fn((options: Record<string, unknown>) => ({ spec: options, tools: options.tools ?? [] })),
  runAgent: vi.fn(),
}));

vi.mock("@future-agi/omega-sdk", async () => {
  const actual = await vi.importActual<typeof import("@future-agi/omega-sdk")>("@future-agi/omega-sdk");
  return { ...actual, agent: omegaSdkMocks.agent, runAgent: omegaSdkMocks.runAgent };
});

const { PatchBasedCodingBackend } = await import(
  "../../../src/orchestration/execution/patch-based-coding-backend"
);
const { NonLocalOllamaBaseUrlError } = await import(
  "../../../src/orchestration/execution/patch-based-coding-backend"
);

interface ScriptedCall {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

function makeFakeGit(
  script: (args: readonly string[], callIndex: number) => ScriptedCall,
): { gitExecFn: GitExecFn; calls: string[][] } {
  const calls: string[][] = [];
  let callIndex = 0;
  const gitExecFn: GitExecFn = (_file, args, _options, callback) => {
    calls.push([...args]);
    const result = script(args, callIndex);
    callIndex += 1;
    queueMicrotask(() => {
      if (result.exitCode === 0) {
        callback(null, result.stdout ?? "", result.stderr ?? "");
      } else {
        callback(Object.assign(new Error(`exit ${result.exitCode}`), { code: result.exitCode }), result.stdout ?? "", result.stderr ?? "");
      }
    });
  };
  return { gitExecFn, calls };
}

/** A git fake that reports a successful, real-looking apply of existing.txt. */
function makeSuccessfulGit(): { gitExecFn: GitExecFn; calls: string[][] } {
  return makeFakeGit((args, index) => {
    if (args[0] === "status" && index >= 3) return { exitCode: 0, stdout: " M existing.txt\n" };
    return { exitCode: 0 };
  });
}

function makeFakeWorktree(root: string, branch = "feature/x"): string {
  const worktreeDir = join(root, "worktree");
  const gitDir = join(root, "gitdir-for-worktree");
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(worktreeDir, ".git"), `gitdir: ${gitDir}\n`, "utf8");
  writeFileSync(join(gitDir, "HEAD"), `ref: refs/heads/${branch}\n`, "utf8");
  return worktreeDir;
}

function validProposalJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    taskId: "exec-1",
    filesChanged: ["existing.txt"],
    diff: ["--- a/existing.txt", "+++ b/existing.txt", "@@ -1 +1 @@", "-old", "+new"].join("\n"),
    explanation: "Fixed it.",
    assumptions: [],
    risks: [],
    ...overrides,
  });
}

function makeRequest(overrides: Partial<AgentExecutionBackendRequest> = {}): AgentExecutionBackendRequest {
  return {
    workflowRunId: "run-1", stepId: "fix", executionId: "exec-1", agentId: "developer",
    correlationId: "corr-1", input: "Fix the bug in existing.txt.", signal: new AbortController().signal,
    ...overrides,
  };
}

describe("PatchBasedCodingBackend", () => {
  let temporaryDirectory: string;
  let workspaceRoot: string;

  beforeEach(() => {
    omegaSdkMocks.agent.mockClear();
    omegaSdkMocks.runAgent.mockReset();
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-patch-backend-"));
    workspaceRoot = makeFakeWorktree(temporaryDirectory);
    writeFileSync(join(workspaceRoot, "existing.txt"), "old\n", "utf8");
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("rejects construction without approvedPaths", () => {
    expect(() => new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: [] })).toThrow();
  });

  it("rejects construction in a non-worktree directory", () => {
    const plain = join(temporaryDirectory, "plain");
    mkdirSync(plain, { recursive: true });
    expect(() => new PatchBasedCodingBackend({ workspaceRoot: plain, approvedPaths: ["x.txt"] }))
      .toThrow(NotAnIsolatedWorktreeError);
  });

  it("rejects a non-local base URL at construction (no paid-provider fallback)", () => {
    expect(() => new PatchBasedCodingBackend({
      workspaceRoot, approvedPaths: ["existing.txt"], baseUrl: "https://api.openai.com",
    })).toThrow(NonLocalOllamaBaseUrlError);
  });

  it("1/11. applies a valid structured model response end-to-end", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validProposalJson() });
    const { gitExecFn } = makeSuccessfulGit();
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") throw new Error("unreachable");
    const output = result.output as Record<string, unknown>;
    expect(output.patchApplied).toBe(true);
    expect(output.actualChangedFiles).toEqual(["existing.txt"]);
    expect(output.provider).toBe("ollama");
    expect(output.model).toBe("ollama:qwen2.5-coder:7b");
  });

  it("17. evidence reports PatchExecutor's real changed files, not the model's self-declared filesChanged", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validProposalJson({ filesChanged: ["existing.txt"] }) });
    // A git fake that reports a DIFFERENT real outcome than what the model declared.
    const { gitExecFn } = makeFakeGit((args, index) => {
      if (args[0] === "status" && index >= 3) return { exitCode: 0, stdout: " M existing.txt\n" };
      return { exitCode: 0 };
    });
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());
    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") throw new Error("unreachable");
    expect((result.output as Record<string, unknown>).actualChangedFiles).toEqual(["existing.txt"]);
  });

  it("2/12. malformed (non-JSON) model narration is reported as failure, never success", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: "I will modify existing.txt to fix the bug by changing the old value to the new value.",
    });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("MALFORMED_PATCH_JSON");
    expect(calls).toHaveLength(0); // PatchExecutor must never even be reached
  });

  it("3. an invalid proposal schema (missing required field) is rejected", async () => {
    const malformed = JSON.parse(validProposalJson()) as Record<string, unknown>;
    delete malformed.explanation;
    omegaSdkMocks.runAgent.mockResolvedValue({ content: JSON.stringify(malformed) });
    const { gitExecFn } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("INVALID_PATCH_SCHEMA");
  });

  it("4. a task ID mismatch is rejected", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validProposalJson({ taskId: "wrong-task" }) });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("TASK_ID_MISMATCH");
    expect(calls).toHaveLength(0);
  });

  it("5. an unauthorized (out-of-scope) path is rejected even if self-consistent with filesChanged", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validProposalJson({
        filesChanged: ["unauthorized.txt"],
        diff: ["--- /dev/null", "+++ b/unauthorized.txt", "@@ -0,0 +1 @@", "+hack"].join("\n"),
      }),
    });
    const { gitExecFn } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("OUT_OF_SCOPE");
  });

  it("6. an invalid unified diff is rejected", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validProposalJson({ diff: "not a real diff at all" }) });
    const { gitExecFn } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("MALFORMED_HEADER");
  });

  it("7. a protected-path patch validation failure is rejected", async () => {
    writeFileSync(join(workspaceRoot, "package.json"), "{}\n", "utf8");
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validProposalJson({
        filesChanged: ["package.json"],
        diff: ["--- a/package.json", "+++ b/package.json", "@@ -1 +1 @@", "-{}", "+{\"x\":1}"].join("\n"),
      }),
    });
    const { gitExecFn } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["package.json"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("PROTECTED_PATH");
  });

  it("8. a git apply failure is reported", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validProposalJson() });
    const { gitExecFn } = makeFakeGit((args) => {
      if (args.includes("--check")) return { exitCode: 0 };
      if (args[0] === "apply") return { exitCode: 1, stderr: "unexpected apply failure" };
      return { exitCode: 0 };
    });
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("APPLY_FAILED");
  });

  it("9. a stale patch is reported distinctly", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validProposalJson() });
    const { gitExecFn } = makeFakeGit((args) => {
      if (args.includes("--check")) return { exitCode: 1, stderr: "error: existing.txt: patch does not apply" };
      return { exitCode: 0 };
    });
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("STALE_PATCH");
  });

  it("10. a no-op patch is reported as failure, not success", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validProposalJson() });
    const { gitExecFn } = makeFakeGit(() => ({ exitCode: 0, stdout: "" }));
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("NO_OP_PATCH");
  });

  it("13. a provider failure unrelated to abort is reported as failed", async () => {
    omegaSdkMocks.runAgent.mockRejectedValue(new Error("model provider failed: 500"));
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result).toEqual({ outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: "model provider failed: 500" } });
    expect(calls).toHaveLength(0);
  });

  it("14a. an already-aborted signal is reported as an unconfirmed abort before any git call", async () => {
    const controller = new AbortController();
    controller.abort();
    omegaSdkMocks.runAgent.mockImplementation(async (_agent: unknown, _input: unknown, options: { run: { signal: AbortSignal } }) => {
      if (options.run.signal.aborted) throw new Error("aborted");
      return { content: validProposalJson() };
    });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest({ signal: controller.signal }));

    expect(result.outcome).toBe("aborted");
    if (result.outcome !== "aborted") throw new Error("unreachable");
    expect(result.confirmed).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("14b. a PatchExecutor-level timeout is mapped to an unconfirmed aborted outcome", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validProposalJson() });
    const timeoutGitExecFn: GitExecFn = (_file, args, _options, callback) => {
      queueMicrotask(() => {
        if (args.includes("--check")) {
          callback(Object.assign(new Error("timed out"), { killed: true }), "", "");
        } else {
          callback(null, "", "");
        }
      });
    };
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn: timeoutGitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("aborted");
    if (result.outcome !== "aborted") throw new Error("unreachable");
    expect(result.confirmed).toBe(false);
    expect(result.reason).toMatch(/timeout/);
  });

  it("15. the model is always routed through the pinned local provider, regardless of what providerFromModel is asked to resolve", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validProposalJson() });
    const { gitExecFn } = makeSuccessfulGit();
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    await backend.execute(makeRequest());

    const runOptions = omegaSdkMocks.runAgent.mock.calls[0][2] as {
      providers: unknown[]; providerFromModel: (model: string) => unknown;
    };
    expect(runOptions.providers).toHaveLength(1);
    expect(runOptions.providerFromModel("anthropic:claude-sonnet-4-6")).toBe(runOptions.providers[0]);
    expect(runOptions.providerFromModel("openai:gpt-4o")).toBe(runOptions.providers[0]);
  });

  it("16. registers an explicitly empty tool list and no sandbox beyond 'none'", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validProposalJson() });
    const { gitExecFn } = makeSuccessfulGit();
    const backend = new PatchBasedCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    await backend.execute(makeRequest());

    const agentCallArgs = omegaSdkMocks.agent.mock.calls[0][0] as { tools: unknown[]; sandbox: { mode: string } };
    expect(agentCallArgs.tools).toEqual([]);
    expect(agentCallArgs.sandbox.mode).toBe("none");
  });
});
