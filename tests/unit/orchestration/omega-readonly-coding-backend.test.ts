import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext } from "@future-agi/omega-core";

const omegaSdkMocks = vi.hoisted(() => ({
  agent: vi.fn((options: Record<string, unknown>) => ({ spec: options, tools: options.tools ?? [] })),
  runAgent: vi.fn(),
}));

vi.mock("@future-agi/omega-sdk", async () => {
  const actual = await vi.importActual<typeof import("@future-agi/omega-sdk")>("@future-agi/omega-sdk");
  return { ...actual, agent: omegaSdkMocks.agent, runAgent: omegaSdkMocks.runAgent };
});

const {
  OmegaReadOnlyCodingBackend,
  NonLocalOllamaBaseUrlError,
  ReadFileToolError,
  createReadFileTool,
} = await import("../../../src/orchestration/execution/omega-readonly-coding-backend");
const {
  DevguardAiRepositoryNotAllowedError,
  DisallowedBranchError,
  NotAnIsolatedWorktreeError,
} = await import("../../../src/orchestration/execution/worktree-safety");
import type { AgentExecutionBackendRequest } from "../../../src/orchestration/execution/agent-execution-backend";

function makeFakeWorktree(root: string, branch = "feature/x"): string {
  const worktreeDir = join(root, "worktree");
  const gitDir = join(root, "gitdir-for-worktree");
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(worktreeDir, ".git"), `gitdir: ${gitDir}\n`, "utf8");
  writeFileSync(join(gitDir, "HEAD"), `ref: refs/heads/${branch}\n`, "utf8");
  return worktreeDir;
}

/**
 * Simulates the one documented behavior of Omega's real `local` sandbox
 * that this tool depends on: "File paths resolve inside [the configured
 * root]" — i.e. a relative path passed to `readFile` is resolved against
 * the sandbox's own root, not the process's current working directory.
 */
function fakeContext(workspaceRoot: string, signal?: AbortSignal): ToolExecutionContext {
  return {
    runId: "run-1", traceId: "trace-1", agent: {} as never, sessionId: "session-1",
    remember: async () => { throw new Error("not used"); },
    learn: async () => undefined,
    sandbox: {
      mode: "local",
      run: async () => { throw new Error("not used"); },
      readFile: async (path: string) => readFileSync(join(workspaceRoot, path), "utf8"),
      writeFile: async () => { throw new Error("not used"); },
      listFiles: async () => [],
    },
    signal,
  } as unknown as ToolExecutionContext;
}

function makeRequest(overrides: Partial<AgentExecutionBackendRequest> = {}): AgentExecutionBackendRequest {
  return {
    workflowRunId: "run-1", stepId: "inspect", executionId: "exec-1", agentId: "investigator",
    correlationId: "corr-1", input: "What is in notes.txt?", signal: new AbortController().signal,
    ...overrides,
  };
}

describe("OmegaReadOnlyCodingBackend construction guards", () => {
  let temporaryDirectory: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-omega-readonly-"));
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("rejects a non-worktree directory", () => {
    const dir = join(temporaryDirectory, "plain");
    mkdirSync(dir, { recursive: true });
    expect(() => new OmegaReadOnlyCodingBackend({ workspaceRoot: dir }))
      .toThrow(NotAnIsolatedWorktreeError);
  });

  it("rejects main/master branches", () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "main");
    expect(() => new OmegaReadOnlyCodingBackend({ workspaceRoot: worktree }))
      .toThrow(DisallowedBranchError);
  });

  it("rejects a workspace inside the devguard-ai repository itself", () => {
    const worktree = makeFakeWorktree(temporaryDirectory);
    expect(() => new OmegaReadOnlyCodingBackend({
      workspaceRoot: worktree,
      repositoryRoot: temporaryDirectory, // force-match for a deterministic test
    })).toThrow(DevguardAiRepositoryNotAllowedError);
  });

  it("rejects a non-local Ollama base URL", () => {
    const worktree = makeFakeWorktree(temporaryDirectory);
    expect(() => new OmegaReadOnlyCodingBackend({ workspaceRoot: worktree, baseUrl: "https://api.openai.com" }))
      .toThrow(NonLocalOllamaBaseUrlError);
  });

  it("accepts a valid isolated worktree on a feature branch", () => {
    const worktree = makeFakeWorktree(temporaryDirectory);
    expect(() => new OmegaReadOnlyCodingBackend({ workspaceRoot: worktree })).not.toThrow();
  });
});

describe("read_file tool execute() — direct, deterministic tests", () => {
  let temporaryDirectory: string;
  let workspaceRoot: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-readfile-tool-"));
    workspaceRoot = join(temporaryDirectory, "workspace");
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(join(workspaceRoot, "notes.txt"), "HELLO_FROM_TEST", "utf8");
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("1. valid file read returns the exact content", async () => {
    const readFileTool = createReadFileTool(workspaceRoot, 1024);
    const result = await readFileTool.execute({ path: "notes.txt" }, fakeContext(workspaceRoot));
    expect(result).toMatchObject({ path: "notes.txt", content: "HELLO_FROM_TEST", bytes: 15 });
  });

  it("2. missing file is rejected", async () => {
    const readFileTool = createReadFileTool(workspaceRoot, 1024);
    await expect(readFileTool.execute({ path: "does-not-exist.txt" }, fakeContext(workspaceRoot)))
      .rejects.toThrow(ReadFileToolError);
  });

  it("3. path traversal outside the workspace is rejected", async () => {
    mkdirSync(join(temporaryDirectory, "outside"), { recursive: true });
    writeFileSync(join(temporaryDirectory, "outside", "secret.txt"), "nope", "utf8");
    const readFileTool = createReadFileTool(workspaceRoot, 1024);
    await expect(readFileTool.execute({ path: "../outside/secret.txt" }, fakeContext(workspaceRoot)))
      .rejects.toThrow(ReadFileToolError);
  });

  it("4. an absolute path is rejected", async () => {
    const readFileTool = createReadFileTool(workspaceRoot, 1024);
    await expect(readFileTool.execute({ path: join(workspaceRoot, "notes.txt") }, fakeContext(workspaceRoot)))
      .rejects.toThrow(ReadFileToolError);
  });

  it("5. a symlink escaping the workspace is rejected", async (context) => {
    mkdirSync(join(temporaryDirectory, "outside"), { recursive: true });
    writeFileSync(join(temporaryDirectory, "outside", "secret.txt"), "nope", "utf8");
    const linkPath = join(workspaceRoot, "escape-link.txt");
    try {
      symlinkSync(join(temporaryDirectory, "outside", "secret.txt"), linkPath, "file");
    } catch {
      context.skip(); // symlink creation unprivileged on this OS/environment; cannot exercise this case here.
      return;
    }
    const readFileTool = createReadFileTool(workspaceRoot, 1024);
    await expect(readFileTool.execute({ path: "escape-link.txt" }, fakeContext(workspaceRoot)))
      .rejects.toThrow(ReadFileToolError);
  });

  it("6. an oversized file is rejected", async () => {
    writeFileSync(join(workspaceRoot, "big.txt"), "x".repeat(2000), "utf8");
    const readFileTool = createReadFileTool(workspaceRoot, 1024);
    await expect(readFileTool.execute({ path: "big.txt" }, fakeContext(workspaceRoot)))
      .rejects.toThrow(ReadFileToolError);
  });

  it("7. malformed tool input (missing/empty/non-string path) is rejected", async () => {
    const readFileTool = createReadFileTool(workspaceRoot, 1024);
    await expect(readFileTool.execute({}, fakeContext(workspaceRoot))).rejects.toThrow(ReadFileToolError);
    await expect(readFileTool.execute({ path: "" }, fakeContext(workspaceRoot))).rejects.toThrow(ReadFileToolError);
    await expect(readFileTool.execute({ path: 42 }, fakeContext(workspaceRoot))).rejects.toThrow(ReadFileToolError);
  });

  it("8. a tool-execution error (sandbox read failure) propagates rather than being hidden", async () => {
    const readFileTool = createReadFileTool(workspaceRoot, 1024);
    const failingContext = {
      ...fakeContext(workspaceRoot),
      sandbox: { readFile: async () => { throw new Error("sandbox blew up"); } },
    } as unknown as ToolExecutionContext;
    await expect(readFileTool.execute({ path: "notes.txt" }, failingContext))
      .rejects.toThrow("sandbox blew up");
  });

  it("9. an already-aborted signal is rejected before any filesystem access", async () => {
    const controller = new AbortController();
    controller.abort();
    const readFileTool = createReadFileTool(workspaceRoot, 1024);
    await expect(readFileTool.execute({ path: "notes.txt" }, fakeContext(workspaceRoot, controller.signal)))
      .rejects.toThrow(/Aborted/);
  });

  it("read_file is marked read-only and non-destructive", () => {
    const readFileTool = createReadFileTool(workspaceRoot, 1024);
    expect(readFileTool.annotations).toMatchObject({ readOnly: true, destructive: false });
  });
});

describe("OmegaReadOnlyCodingBackend.execute() — mocked runAgent", () => {
  let temporaryDirectory: string;
  let workspaceRoot: string;

  beforeEach(() => {
    omegaSdkMocks.agent.mockClear();
    omegaSdkMocks.runAgent.mockReset();
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-omega-readonly-run-"));
    workspaceRoot = makeFakeWorktree(temporaryDirectory);
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("10. registers exactly one tool (read_file) and no write/shell/git/network tool", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: "ok", toolResults: [] });
    const backend = new OmegaReadOnlyCodingBackend({ workspaceRoot });

    await backend.execute(makeRequest());

    const agentCallArgs = omegaSdkMocks.agent.mock.calls[0][0] as { tools: Array<{ name: string }>; sandbox: { network: string } };
    expect(agentCallArgs.tools).toHaveLength(1);
    expect(agentCallArgs.tools[0].name).toBe("read_file");
    expect(agentCallArgs.sandbox.network).toBe("none");
  });

  it("reports real tool-call evidence when the model actually invoked read_file", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: "The file contains HELLO_FROM_TEST.",
      toolResults: [{ id: "call-1", name: "read_file", ok: true, content: { path: "notes.txt", content: "HELLO_FROM_TEST" } }],
    });
    const backend = new OmegaReadOnlyCodingBackend({ workspaceRoot });

    const result = await backend.execute(makeRequest());

    expect(result).toEqual({
      outcome: "succeeded",
      output: {
        content: "The file contains HELLO_FROM_TEST.",
        toolCallCount: 1,
        readFileCallCount: 1,
        readFileSuccessCount: 1,
      },
    });
  });

  it("accurately reports zero tool calls when the model only narrated (never interprets final_text as proof)", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({
      content: '{"name": "read_file", "arguments": {"path": "notes.txt"}}',
      toolResults: [],
    });
    const backend = new OmegaReadOnlyCodingBackend({ workspaceRoot });

    const result = await backend.execute(makeRequest());

    expect(result).toEqual({
      outcome: "succeeded",
      output: {
        content: '{"name": "read_file", "arguments": {"path": "notes.txt"}}',
        toolCallCount: 0,
        readFileCallCount: 0,
        readFileSuccessCount: 0,
      },
    });
  });

  it("forwards the request's AbortSignal into runAgent's run options", async () => {
    omegaSdkMocks.runAgent.mockResolvedValue({ content: "ok", toolResults: [] });
    const backend = new OmegaReadOnlyCodingBackend({ workspaceRoot });
    const controller = new AbortController();

    await backend.execute(makeRequest({ signal: controller.signal }));

    const runOptions = omegaSdkMocks.runAgent.mock.calls[0][2] as { run: { signal: AbortSignal } };
    expect(runOptions.run.signal).toBe(controller.signal);
  });

  it("maps a provider failure unrelated to abort to a typed failed outcome", async () => {
    omegaSdkMocks.runAgent.mockRejectedValue(new Error("model provider failed: 500"));
    const backend = new OmegaReadOnlyCodingBackend({ workspaceRoot });

    const result = await backend.execute(makeRequest());

    expect(result).toEqual({
      outcome: "failed",
      error: { code: "OMEGA_PROVIDER_ERROR", message: "model provider failed: 500" },
    });
  });
});
