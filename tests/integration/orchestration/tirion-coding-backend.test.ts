import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DisallowedBranchError,
  NonLocalProviderProfileError,
  NotAnIsolatedWorktreeError,
  TirionCodingBackend,
  type TirionSpawnFn,
} from "../../../src/orchestration/execution/tirion-coding-backend";
import type { AgentExecutionBackendRequest } from "../../../src/orchestration/execution/agent-execution-backend";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  type WorkflowRunId,
  type WorkflowState,
} from "../../../src/orchestration/contracts/workflow";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import type { AgentDefinitionInput } from "../../../src/orchestration/contracts/agent";
import { SqliteWorkflowStore } from "../../../src/orchestration/persistence/sqlite-store";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import { WorkflowExecutionOrchestrator } from "../../../src/orchestration/workflow-execution-orchestrator";
import { AgentExecutionAdapter } from "../../../src/orchestration/agent-execution-adapter";

class FakeChildProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
}

interface FakeRunBehavior {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number | null;
  readonly spawnError?: Error;
}

/** Builds a TirionSpawnFn whose behavior and abort handling are fully scripted, with no real subprocess. */
function makeFakeSpawn(
  behaviorFor: (args: readonly string[]) => FakeRunBehavior,
): { spawnFn: TirionSpawnFn; calls: string[][] } {
  const calls: string[][] = [];
  const spawnFn: TirionSpawnFn = (_command, args, options) => {
    calls.push([...args]);
    const child = new FakeChildProcess();
    const behavior = behaviorFor(args);

    const settle = (): void => {
      if (behavior.stdout !== undefined) child.stdout.emit("data", Buffer.from(behavior.stdout));
      if (behavior.stderr !== undefined) child.stderr.emit("data", Buffer.from(behavior.stderr));
      if (behavior.spawnError) {
        child.emit("error", behavior.spawnError);
        return;
      }
      child.emit("exit", behavior.exitCode ?? 0, null);
    };

    if (options.signal.aborted) {
      queueMicrotask(settle);
    } else {
      options.signal.addEventListener("abort", () => queueMicrotask(settle), { once: true });
      // A run that is never aborted settles itself immediately (fake has no real async work).
      queueMicrotask(() => {
        if (!options.signal.aborted) settle();
      });
    }

    return child as unknown as ChildProcess;
  };
  return { spawnFn, calls };
}

function completedResultJson(finalText: string, toolCalls = 0): string {
  return JSON.stringify({
    schema_version: 1,
    session_id: "sess_fake",
    outcome: { status: "completed" },
    exit_code: 0,
    exit_classification: "success",
    final_text: finalText,
    provider: "ollama",
    configured_model: "qwen2.5-coder:7b",
    approval_bypass: false,
    permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 0 },
    tools: { calls: toolCalls, successes: toolCalls, errors: 0, denials: 0 },
  });
}

function failedResultJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema_version: 1,
    session_id: "sess_fake",
    outcome: { status: "cancelled" },
    exit_code: 1,
    exit_classification: "failed",
    incomplete: { reason: "failed" },
    error: "agent error: something went wrong",
    provider: "ollama",
    approval_bypass: false,
    permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 0 },
    ...overrides,
  });
}

function makeRequest(overrides: Partial<AgentExecutionBackendRequest> = {}): AgentExecutionBackendRequest {
  return {
    workflowRunId: "run-1",
    stepId: "fix",
    executionId: "exec-1",
    agentId: "developer",
    correlationId: "corr-1",
    input: "Inspect the project and propose a minimal fix.",
    signal: new AbortController().signal,
    ...overrides,
  };
}

/** Fabricates the standard git-worktree on-disk layout without invoking real git. */
function makeFakeWorktree(root: string, branch: string | null): string {
  const worktreeDir = join(root, "worktree");
  const gitDir = join(root, "gitdir-for-worktree");
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(worktreeDir, ".git"), `gitdir: ${gitDir}\n`, "utf8");
  writeFileSync(join(gitDir, "HEAD"), branch ? `ref: refs/heads/${branch}\n` : "deadbeef\n", "utf8");
  return worktreeDir;
}

function makeMainCheckoutLike(root: string): string {
  const dir = join(root, "main-checkout");
  mkdirSync(join(dir, ".git"), { recursive: true }); // .git as a DIRECTORY = main checkout, not a worktree
  return dir;
}

describe("TirionCodingBackend", () => {
  let temporaryDirectory: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-tirion-"));
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("1. invokes Tirion with the verified headless/security flags and no file-edit tools by default", async () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/fix-lint");
    const { spawnFn, calls } = makeFakeSpawn(() => ({
      stdout: completedResultJson("ok"),
    }));
    const backend = new TirionCodingBackend({ workingDirectory: worktree, spawnFn });

    await backend.execute(makeRequest({ input: "find one issue" }));

    expect(calls).toHaveLength(1);
    const args = calls[0];
    expect(args).toContain("--prompt");
    expect(args[args.indexOf("--prompt") + 1]).toBe("find one issue");
    expect(args).toEqual(expect.arrayContaining([
      "--build-provider-profile", "ollama",
      "--build-base-model", "qwen2.5-coder:7b",
      "--access", "workspace",
      "--prompt-permission-mode", "fail-on-ask",
      "--format", "result-json",
    ]));
    // Verified live: Ollama rejects --output-schema whenever tools are
    // offered (every Build-mode turn offers tools), so it is never passed.
    expect(args).not.toContain("--output-schema");
    expect(args).not.toContain("--allow-network");
    for (const tool of ["apply_patch", "write_file", "notebook_edit", "plan_patch"]) {
      expect(args).toEqual(expect.arrayContaining(["--deny-tool", tool]));
    }
  });

  it("allows file-edit tools only when allowFileEdits is explicitly set", async () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/fix-lint");
    const { spawnFn, calls } = makeFakeSpawn(() => ({ stdout: completedResultJson("ok") }));
    const backend = new TirionCodingBackend({ workingDirectory: worktree, spawnFn, allowFileEdits: true });

    await backend.execute(makeRequest());

    expect(calls[0]).not.toContain("--deny-tool");
  });

  it("2. converts a successful result-json final_text into structured execution output", async () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
    const { spawnFn } = makeFakeSpawn(() => ({
      stdout: completedResultJson("Found an unused constant UNUSED_DISCOUNT_LABEL in pricing.js.", 3),
    }));
    const backend = new TirionCodingBackend({ workingDirectory: worktree, spawnFn });

    const result = await backend.execute(makeRequest());

    expect(result).toEqual({
      outcome: "succeeded",
      output: {
        content: "Found an unused constant UNUSED_DISCOUNT_LABEL in pricing.js.",
        toolCalls: 3,
      },
    });
  });

  it("3. a nonzero exit code is mapped to a typed failed outcome", async () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
    const { spawnFn } = makeFakeSpawn(() => ({ stdout: failedResultJson(), exitCode: 1 }));
    const backend = new TirionCodingBackend({ workingDirectory: worktree, spawnFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("TIRION_RUN_FAILED");
    expect(result.error.message).toMatch(/something went wrong/);
  });

  it("4. a --timeout-driven termination while the signal is aborted is reported as an unconfirmed-success-free abort", async () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
    const controller = new AbortController();
    const { spawnFn } = makeFakeSpawn(() => ({
      stdout: failedResultJson({ exit_code: 143, outcome: { status: "cancelled" } }),
      exitCode: 143,
    }));
    const backend = new TirionCodingBackend({ workingDirectory: worktree, spawnFn });
    controller.abort(new Error("timed out"));

    const result = await backend.execute(makeRequest({ signal: controller.signal }));

    expect(result.outcome).toBe("aborted");
    if (result.outcome !== "aborted") throw new Error("unreachable");
    expect(result.confirmed).toBe(true);
  });

  it("5. an externally fired AbortSignal that kills the subprocess is reported as a confirmed abort", async () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
    const controller = new AbortController();
    const { spawnFn } = makeFakeSpawn(() => ({
      spawnError: Object.assign(new Error("The operation was aborted"), { name: "AbortError" }),
    }));
    const backend = new TirionCodingBackend({ workingDirectory: worktree, spawnFn });

    const promise = backend.execute(makeRequest({ signal: controller.signal }));
    controller.abort(new Error("caller cancelled"));
    const result = await promise;

    expect(result.outcome).toBe("aborted");
    if (result.outcome !== "aborted") throw new Error("unreachable");
    expect(result.confirmed).toBe(true);
  });

  it("6a. malformed stdout (not JSON) is reported as failed, never a false success", async () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
    const { spawnFn } = makeFakeSpawn(() => ({ stdout: "not json at all", exitCode: 0 }));
    const backend = new TirionCodingBackend({ workingDirectory: worktree, spawnFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("MALFORMED_TIRION_OUTPUT");
  });

  it("6b. a completed run with an empty final_text is reported as failed, never a false success", async () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
    const { spawnFn } = makeFakeSpawn(() => ({
      stdout: JSON.stringify({
        outcome: { status: "completed" }, exit_code: 0, final_text: "", provider: "ollama",
      }),
      exitCode: 0,
    }));
    const backend = new TirionCodingBackend({ workingDirectory: worktree, spawnFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("MALFORMED_TIRION_OUTPUT");
  });

  it("7. a permission denial is reported as a distinctly coded failure", async () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
    const { spawnFn } = makeFakeSpawn(() => ({
      stdout: failedResultJson({ permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 1 } }),
      exitCode: 1,
    }));
    const backend = new TirionCodingBackend({ workingDirectory: worktree, spawnFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("PERMISSION_DENIED");
  });

  it("8. secret-looking stderr content never reaches the typed result", async () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
    const { spawnFn } = makeFakeSpawn(() => ({
      stdout: failedResultJson(),
      stderr: "warning: leaked token sk-THIS_IS_A_SECRET_VALUE in env dump",
      exitCode: 1,
    }));
    const backend = new TirionCodingBackend({ workingDirectory: worktree, spawnFn });

    const result = await backend.execute(makeRequest());

    expect(JSON.stringify(result)).not.toContain("THIS_IS_A_SECRET_VALUE");
  });

  it("9a. construction rejects a non-local provider profile outright", () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
    expect(() => new TirionCodingBackend({ workingDirectory: worktree, providerProfile: "openai" }))
      .toThrow(NonLocalProviderProfileError);
  });

  it("9b. a run-time report of a different provider than configured is rejected, never accepted", async () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
    const { spawnFn } = makeFakeSpawn(() => ({
      stdout: JSON.stringify({
        outcome: { status: "completed" }, exit_code: 0, final_text: "ok",
        provider: "anthropic",
      }),
      exitCode: 0,
    }));
    const backend = new TirionCodingBackend({ workingDirectory: worktree, spawnFn });

    const result = await backend.execute(makeRequest());

    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") throw new Error("unreachable");
    expect(result.error.code).toBe("UNEXPECTED_PROVIDER");
  });

  it("10. integrates end-to-end through AgentExecutionAdapter with real SQLite persistence", async () => {
    const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
    const { spawnFn } = makeFakeSpawn(() => ({
      stdout: completedResultJson("Identified one unused variable."),
    }));
    const backend = new TirionCodingBackend({ workingDirectory: worktree, spawnFn });

    const definition = WorkflowDefinitionSchema.parse({
      id: "coding", name: "Coding", version: "1.0.0",
      steps: [{ id: "fix", name: "Fix", agentId: "developer", dependencies: [] }],
    });
    const timestamp = "2026-01-01T00:00:00.000Z";
    const state: WorkflowState = WorkflowStateSchema.parse({
      workflowId: "coding", workflowRunId: "run-1", status: "running",
      currentStepId: null, nextStepId: "fix", completedStepIds: [],
      stepStates: [{ stepId: "fix", status: "pending", attemptCount: 0 }],
      pendingApprovalId: null, startedAt: timestamp, updatedAt: timestamp,
    });

    const databasePath = join(temporaryDirectory, "nested", "workflow.db");
    const seed = new SqliteWorkflowStore(databasePath);
    seed.createWorkflowRun({ workflowRunId: "run-1" as WorkflowRunId, definition, state });
    seed.close();

    const registry = new AgentRegistry();
    const agentDefinition: AgentDefinitionInput = {
      id: "developer", role: "Developer", version: "1.0.0", description: "Fixes.",
      inputSchemaId: "d.input", outputSchemaId: "d.output",
      executionPolicy: { timeoutMs: 60_000, maxAttempts: 1 }, enabled: true,
    };
    registry.register(agentDefinition);

    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    const result = await adapter.execute({
      workflowRunId: "run-1" as WorkflowRunId, stepId: "fix", correlationId: "corr-1",
      input: "Inspect and propose a fix.",
    });

    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") throw new Error("unreachable");
    expect(result.execution.output).toEqual({ content: "Identified one unused variable.", toolCalls: 0 });
    coordinator.close();
  });

  it("11. refuses to run in the main checkout (repository isolation)", () => {
    mkdirSync(temporaryDirectory, { recursive: true });
    execFileSync("git", ["init", "-q", temporaryDirectory]);
    // A freshly `git init`-ed directory's .git is a real directory, exactly
    // like the main checkout — never a linked worktree.
    expect(() => new TirionCodingBackend({ workingDirectory: temporaryDirectory }))
      .toThrow(NotAnIsolatedWorktreeError);
  });

  it("11b. refuses a directory with no .git at all", () => {
    const plainDir = join(temporaryDirectory, "not-a-repo");
    mkdirSync(plainDir, { recursive: true });
    expect(() => new TirionCodingBackend({ workingDirectory: plainDir }))
      .toThrow(NotAnIsolatedWorktreeError);
  });

  it("11c. also refuses a fabricated main-checkout-shaped directory", () => {
    const mainLike = makeMainCheckoutLike(temporaryDirectory);
    expect(() => new TirionCodingBackend({ workingDirectory: mainLike }))
      .toThrow(NotAnIsolatedWorktreeError);
  });

  it("12. refuses to run on a disallowed branch (no main-branch mutation) using a REAL git worktree", () => {
    const repoDir = join(temporaryDirectory, "repo");
    mkdirSync(repoDir, { recursive: true });
    // The primary checkout keeps branch "trunk" so "main" is free for a
    // worktree to check out below (git refuses to check out a branch that
    // is already checked out elsewhere).
    execFileSync("git", ["init", "-q", "-b", "trunk", repoDir]);
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
    writeFileSync(join(repoDir, "README.md"), "hello\n", "utf8");
    execFileSync("git", ["-C", repoDir, "add", "README.md"]);
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);

    const mainWorktree = join(temporaryDirectory, "main-worktree");
    execFileSync("git", ["-C", repoDir, "worktree", "add", "-b", "main", mainWorktree, "trunk"]);
    expect(() => new TirionCodingBackend({ workingDirectory: mainWorktree }))
      .toThrow(DisallowedBranchError);

    const featureWorktree = join(temporaryDirectory, "feature-worktree");
    execFileSync("git", ["-C", repoDir, "worktree", "add", "-b", "feature/real", featureWorktree, "trunk"]);
    expect(() => new TirionCodingBackend({ workingDirectory: featureWorktree })).not.toThrow();
  });

  it("12b. a disallowed-branch fabricated worktree is also refused", () => {
    const worktreeOnMain = makeFakeWorktree(temporaryDirectory, "main");
    expect(() => new TirionCodingBackend({ workingDirectory: worktreeOnMain }))
      .toThrow(DisallowedBranchError);
  });
});
