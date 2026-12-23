import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitExecFn } from "../../../src/orchestration/execution/patch-executor";
import type { AgentExecutionBackendRequest } from "../../../src/orchestration/execution/agent-execution-backend";

const omegaSdkMocks = vi.hoisted(() => ({
  agent: vi.fn((options: Record<string, unknown>) => ({ spec: options, tools: options.tools ?? [] })),
  runAgent: vi.fn(),
}));

vi.mock("@future-agi/omega-sdk", async () => {
  const actual = await vi.importActual<typeof import("@future-agi/omega-sdk")>("@future-agi/omega-sdk");
  return { ...actual, agent: omegaSdkMocks.agent, runAgent: omegaSdkMocks.runAgent };
});

const { StructuredEditCodingBackend, NonLocalOllamaBaseUrlError } = await import(
  "../../../src/orchestration/execution/structured-edit-coding-backend"
);
const { NotAnIsolatedWorktreeError } = await import("../../../src/orchestration/execution/worktree-safety");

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

/** A git fake that reports a successful, real-looking apply of the given file(s). */
function makeSuccessfulGit(statusOutput = " M existing.txt\n"): { gitExecFn: GitExecFn; calls: string[][] } {
  return makeFakeGit((args, index) => {
    if (args[0] === "status" && index >= 3) return { exitCode: 0, stdout: statusOutput };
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

function validStructuredEditJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    taskId: "exec-1",
    edits: [{ path: "existing.txt", operation: "replace", oldText: "old", newText: "new" }],
    explanation: "Fixed it.",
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

describe("StructuredEditCodingBackend", () => {
  let temporaryDirectory: string;
  let workspaceRoot: string;

  beforeEach(() => {
    omegaSdkMocks.agent.mockClear();
    omegaSdkMocks.runAgent.mockReset();
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-structured-edit-backend-"));
    workspaceRoot = makeFakeWorktree(temporaryDirectory);
    writeFileSync(join(workspaceRoot, "existing.txt"), "old\n", "utf8");
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("rejects construction without approvedPaths", () => {
    expect(() => new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: [] })).toThrow();
  });

  it("rejects construction in a non-worktree directory", () => {
    const plain = join(temporaryDirectory, "plain");
    mkdirSync(plain, { recursive: true });
    expect(() => new StructuredEditCodingBackend({ workspaceRoot: plain, approvedPaths: ["x.txt"] }))
      .toThrow(NotAnIsolatedWorktreeError);
  });

  it("rejects a non-local base URL at construction (no paid-provider fallback)", () => {
    expect(() => new StructuredEditCodingBackend({
      workspaceRoot, approvedPaths: ["existing.txt"], baseUrl: "https://api.openai.com",
    })).toThrow(NonLocalOllamaBaseUrlError);
  });

  it("applies a valid structured replacement end-to-end", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validStructuredEditJson() });
    const { gitExecFn } = makeSuccessfulGit();
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") throw new Error("unreachable");
    const output = result.output as Record<string, unknown>;
    expect(output.patchApplied).toBe(true);
    expect(output.actualChangedFiles).toEqual(["existing.txt"]);
    expect(output.provider).toBe("ollama");
    expect(output.model).toBe("ollama:qwen2.5-coder:7b");
    expect(output.proposedFiles).toEqual(["existing.txt"]);
  });

  it("applies a single fenced JSON proposal through the same patch validation", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: `\`\`\`json\n${validStructuredEditJson()}\n\`\`\``,
    });
    const { gitExecFn } = makeSuccessfulGit();
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") throw new Error("unreachable");
    expect(result.output).toMatchObject({
      actualChangedFiles: ["existing.txt"],
      patchApplied: true,
    });
  });

  it("applies multiple edits across different files end-to-end", async () => {
    writeFileSync(join(workspaceRoot, "second.txt"), "bar\n", "utf8");
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validStructuredEditJson({
        edits: [
          { path: "existing.txt", operation: "replace", oldText: "old", newText: "new" },
          { path: "second.txt", operation: "replace", oldText: "bar", newText: "baz" },
        ],
      }),
    });
    const { gitExecFn } = makeSuccessfulGit(" M existing.txt\n M second.txt\n");
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt", "second.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") throw new Error("unreachable");
    const output = result.output as Record<string, unknown>;
    expect(output.actualChangedFiles).toEqual(["existing.txt", "second.txt"]);
  });

  it("rejects malformed (non-JSON) model narration, never applying git", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: "I will change existing.txt from old to new.",
    });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("MALFORMED_EDIT_JSON");
    expect(calls).toHaveLength(0);
  });

  it("rejects schema-invalid fenced JSON, never applying git", async () => {
    const malformed = JSON.parse(validStructuredEditJson()) as Record<string, unknown>;
    malformed.unexpectedField = "oops";
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: `\`\`\`json\n${JSON.stringify(malformed)}\n\`\`\``,
    });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("INVALID_EDIT_SCHEMA");
    expect(calls).toHaveLength(0);
  });

  it("rejects an invalid proposal schema (unknown field), never applying git", async () => {
    const malformed = JSON.parse(validStructuredEditJson()) as Record<string, unknown>;
    malformed.unexpectedField = "oops";
    omegaSdkMocks.runAgent.mockResolvedValue({ content: JSON.stringify(malformed) });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("INVALID_EDIT_SCHEMA");
    expect(calls).toHaveLength(0);
  });

  it("rejects a task ID mismatch, never applying git", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validStructuredEditJson({ taskId: "wrong-task" }) });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("TASK_ID_MISMATCH");
    expect(calls).toHaveLength(0);
  });

  it("rejects oldText that does not occur in the file, never applying git", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validStructuredEditJson({ edits: [{ path: "existing.txt", operation: "replace", oldText: "not-present", newText: "x" }] }),
    });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("MISSING_OLD_TEXT_MATCH");
    expect(calls).toHaveLength(0);
  });

  it("rejects oldText that occurs more than once, never applying git", async () => {
    writeFileSync(join(workspaceRoot, "existing.txt"), "old\nold\n", "utf8");
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validStructuredEditJson() });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("AMBIGUOUS_OLD_TEXT_MATCH");
    expect(calls).toHaveLength(0);
  });

  it("rejects an unauthorized (out-of-scope) path, never applying git", async () => {
    writeFileSync(join(workspaceRoot, "unauthorized.txt"), "old\n", "utf8");
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validStructuredEditJson({ edits: [{ path: "unauthorized.txt", operation: "replace", oldText: "old", newText: "new" }] }),
    });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("OUT_OF_SCOPE");
    expect(calls).toHaveLength(0);
  });

  it("rejects a protected-path edit, never applying git", async () => {
    writeFileSync(join(workspaceRoot, "package.json"), "{}\n", "utf8");
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validStructuredEditJson({ edits: [{ path: "package.json", operation: "replace", oldText: "{}", newText: "{\"x\":1}" }] }),
    });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["package.json"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("PROTECTED_PATH");
    expect(calls).toHaveLength(0);
  });

  it("rejects a no-op edit (identical oldText/newText), never applying git", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: validStructuredEditJson({ edits: [{ path: "existing.txt", operation: "replace", oldText: "old", newText: "old" }] }),
    });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("NO_OP_EDIT");
    expect(calls).toHaveLength(0);
  });

  it("reports a git apply failure", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validStructuredEditJson() });
    const { gitExecFn } = makeFakeGit((args) => {
      if (args.includes("--check")) return { exitCode: 0 };
      if (args[0] === "apply") return { exitCode: 1, stderr: "unexpected apply failure" };
      return { exitCode: 0 };
    });
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("APPLY_FAILED");
  });

  it("reports actual Git-verified changed files, not just the model's proposed paths", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validStructuredEditJson() });
    const { gitExecFn } = makeSuccessfulGit(" M existing.txt\n");
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") throw new Error("unreachable");
    expect((result.output as Record<string, unknown>).actualChangedFiles).toEqual(["existing.txt"]);
  });

  it("reports a no-op patch (git apply succeeded but nothing actually changed) as failure", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validStructuredEditJson() });
    const { gitExecFn } = makeFakeGit(() => ({ exitCode: 0, stdout: "" }));
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("NO_OP_PATCH");
  });

  it("reports a provider failure unrelated to abort as failed, never reaching git", async () => {
    omegaSdkMocks.runAgent.mockRejectedValue(new Error("model provider failed: 500"));
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result).toEqual({ outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: "model provider failed: 500" } });
    expect(calls).toHaveLength(0);
  });

  it("reports an already-aborted signal as an unconfirmed abort before any git call", async () => {
    const controller = new AbortController();
    controller.abort();
    omegaSdkMocks.runAgent.mockImplementation(async (_agent: unknown, _input: unknown, options: { run: { signal: AbortSignal } }) => {
      if (options.run.signal.aborted) throw new Error("aborted");
      return { content: validStructuredEditJson() };
    });
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    const result = await backend.execute(makeRequest({ signal: controller.signal }));

    expect(result.outcome).toBe("aborted");
    if (result.outcome !== "aborted") throw new Error("unreachable");
    expect(result.confirmed).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("maps a PatchExecutor-level timeout to an unconfirmed aborted outcome", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validStructuredEditJson() });
    const timeoutGitExecFn: GitExecFn = (_file, args, _options, callback) => {
      queueMicrotask(() => {
        if (args.includes("--check")) {
          callback(Object.assign(new Error("timed out"), { killed: true }), "", "");
        } else {
          callback(null, "", "");
        }
      });
    };
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn: timeoutGitExecFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("aborted");
    if (result.outcome !== "aborted") throw new Error("unreachable");
    expect(result.confirmed).toBe(false);
    expect(result.reason).toMatch(/timeout/);
  });

  it("registers an explicitly empty tool list and no sandbox beyond 'none'", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validStructuredEditJson() });
    const { gitExecFn } = makeSuccessfulGit();
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    await backend.execute(makeRequest());

    const agentCallArgs = omegaSdkMocks.agent.mock.calls[0][0] as { tools: unknown[]; sandbox: { mode: string } };
    expect(agentCallArgs.tools).toEqual([]);
    expect(agentCallArgs.sandbox.mode).toBe("none");
  });

  it("always routes the model through the pinned local provider, regardless of what providerFromModel is asked to resolve", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: validStructuredEditJson() });
    const { gitExecFn } = makeSuccessfulGit();
    const backend = new StructuredEditCodingBackend({ workspaceRoot, approvedPaths: ["existing.txt"], gitExecFn });

    await backend.execute(makeRequest());

    const runOptions = omegaSdkMocks.runAgent.mock.calls[0][2] as {
      providers: unknown[]; providerFromModel: (model: string) => unknown;
    };
    expect(runOptions.providers).toHaveLength(1);
    expect(runOptions.providerFromModel("anthropic:claude-sonnet-4-6")).toBe(runOptions.providers[0]);
  });
});
