import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PatchExecutor,
  type GitExecFn,
} from "../../../src/orchestration/execution/patch-executor";
import type { PatchProposal } from "../../../src/orchestration/execution/patch-proposal";
import { DisallowedBranchError, NotAnIsolatedWorktreeError } from "../../../src/orchestration/execution/worktree-safety";

interface ScriptedCall {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly killed?: boolean;
  readonly code?: number | string;
}

function makeFakeGit(
  script: (args: readonly string[], callIndex: number) => ScriptedCall,
): { gitExecFn: GitExecFn; calls: string[][] } {
  const calls: string[][] = [];
  let callIndex = 0;
  const gitExecFn: GitExecFn = (_file, args, options, callback) => {
    calls.push([...args]);
    const result = script(args, callIndex);
    callIndex += 1;
    queueMicrotask(() => {
      if (options.signal?.aborted) {
        callback(Object.assign(new Error("aborted"), { code: "ABORT_ERR" }), "", "");
        return;
      }
      if (result.exitCode === 0) {
        callback(null, result.stdout ?? "", result.stderr ?? "");
        return;
      }
      callback(
        Object.assign(new Error(`exit ${result.exitCode}`), {
          code: result.code ?? result.exitCode,
          killed: result.killed ?? false,
        }),
        result.stdout ?? "",
        result.stderr ?? "",
      );
    });
  };
  return { gitExecFn, calls };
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

function makeProposal(overrides: Partial<PatchProposal> = {}): PatchProposal {
  return {
    taskId: "TASK-1",
    filesChanged: ["existing.txt"],
    diff: ["--- a/existing.txt", "+++ b/existing.txt", "@@ -1 +1 @@", "-old", "+new"].join("\n"),
    explanation: "Updated existing.txt.",
    assumptions: [],
    risks: [],
    ...overrides,
  };
}

describe("PatchExecutor — deterministic tests with an injected git runner", () => {
  let temporaryDirectory: string;
  let workspaceRoot: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-patch-executor-"));
    workspaceRoot = makeFakeWorktree(temporaryDirectory);
    writeFileSync(join(workspaceRoot, "existing.txt"), "old\n", "utf8");
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("rejects construction in the main checkout (not a worktree)", () => {
    const plain = join(temporaryDirectory, "plain");
    mkdirSync(plain, { recursive: true });
    expect(() => new PatchExecutor({ workspaceRoot: plain })).toThrow(NotAnIsolatedWorktreeError);
  });

  it("rejects construction on main/master", () => {
    const mainWorktree = makeFakeWorktree(temporaryDirectory, "main");
    expect(() => new PatchExecutor({ workspaceRoot: mainWorktree })).toThrow(DisallowedBranchError);
  });

  it("rejects an apply call with no approvedPaths", async () => {
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: [] });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("missing_approved_paths");
    expect(calls).toHaveLength(0);
  });

  it("rejects an invalid patch before any git call beyond the baseline status", async () => {
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({
      proposal: makeProposal({ diff: "not a real diff" }),
      approvedPaths: ["existing.txt"],
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("malformed_header");
    expect(calls).toHaveLength(1); // only the baseline `git status --porcelain`
  });

  it("rejects a diff path outside the authorized approvedPaths", async () => {
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({
      proposal: makeProposal(),
      approvedPaths: ["some-other-file.txt"],
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("out_of_scope");
    expect(calls).toHaveLength(1);
  });

  it("rejects a diff touching a protected path", async () => {
    writeFileSync(join(workspaceRoot, "package.json"), "{}\n", "utf8");
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({
      proposal: makeProposal({
        filesChanged: ["package.json"],
        diff: ["--- a/package.json", "+++ b/package.json", "@@ -1 +1 @@", "-{}", "+{\"x\":1}"].join("\n"),
      }),
      approvedPaths: ["package.json"],
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("protected_path");
    expect(calls).toHaveLength(1);
  });

  it("detects the worktree changing between the baseline and the pre-apply status check", async () => {
    const { gitExecFn } = makeFakeGit((args, index) => {
      // Call 0 is the initial baseline status; call 1 is the pre-apply
      // re-check — making them disagree simulates a concurrent change.
      if (args[0] === "status" && index === 1) return { exitCode: 0, stdout: "?? unexpected-new-file.txt\n" };
      return { exitCode: 0 };
    });
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("worktree_changed_concurrently");
  });

  it("classifies a git apply --check failure as check_failed by default", async () => {
    const { gitExecFn } = makeFakeGit((args) => {
      if (args.includes("--check")) return { exitCode: 1, stderr: "error: corrupt patch" };
      return { exitCode: 0 };
    });
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("check_failed");
  });

  it("classifies a git apply --check failure with staleness wording as stale_patch", async () => {
    const { gitExecFn } = makeFakeGit((args) => {
      if (args.includes("--check")) return { exitCode: 1, stderr: "error: existing.txt: patch does not apply" };
      return { exitCode: 0 };
    });
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("stale_patch");
  });

  it("reports apply_failed when git apply fails despite a successful --check", async () => {
    const { gitExecFn } = makeFakeGit((args) => {
      if (args.includes("--check")) return { exitCode: 0 };
      if (args[0] === "apply") return { exitCode: 1, stderr: "error: unexpected failure applying" };
      return { exitCode: 0 };
    });
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("apply_failed");
  });

  it("reports no_op_patch when git apply succeeds but status shows no actual change", async () => {
    const { gitExecFn } = makeFakeGit(() => ({ exitCode: 0, stdout: "" }));
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("no_op_patch");
  });

  it("reports actual_diff_mismatch when the real change does not match the authorized file set", async () => {
    const { gitExecFn } = makeFakeGit((args, index) => {
      if (args[0] === "status" && index >= 3) return { exitCode: 0, stdout: " M existing.txt\n M unexpected-extra.txt\n" };
      return { exitCode: 0 };
    });
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("actual_diff_mismatch");
    expect(result.actualChangedFiles).toEqual(["existing.txt", "unexpected-extra.txt"]);
  });

  it("succeeds and reports exactly the real changed files when everything lines up", async () => {
    const { gitExecFn } = makeFakeGit((args, index) => {
      if (args[0] === "status" && index >= 3) return { exitCode: 0, stdout: " M existing.txt\n" };
      return { exitCode: 0 };
    });
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result).toEqual({ ok: true, changedFiles: ["existing.txt"], warnings: [] });
  });

  it("never attributes a pre-existing untracked file to this execution's changedFiles", async () => {
    const { gitExecFn } = makeFakeGit((args, index) => {
      if (args[0] === "status" && index < 2) return { exitCode: 0, stdout: "?? pre-existing-untracked.txt\n" };
      if (args[0] === "status" && index >= 3) return { exitCode: 0, stdout: "?? pre-existing-untracked.txt\n M existing.txt\n" };
      return { exitCode: 0 };
    });
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result).toEqual({ ok: true, changedFiles: ["existing.txt"], warnings: [] });
  });

  it("reports timeout when git apply --check is killed", async () => {
    const { gitExecFn } = makeFakeGit((args) => {
      if (args.includes("--check")) return { exitCode: 1, killed: true };
      return { exitCode: 0 };
    });
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn, timeoutMs: 50 });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("timeout");
  });

  it("reports aborted when the signal is already aborted before the call starts", async () => {
    const { gitExecFn, calls } = makeFakeGit(() => ({ exitCode: 0 }));
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });
    const controller = new AbortController();
    controller.abort();

    const result = await executor.applyPatch({
      proposal: makeProposal(), approvedPaths: ["existing.txt"], signal: controller.signal,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("aborted");
    expect(calls).toHaveLength(0);
  });

  it("reports aborted when the signal fires mid-run, during a git call", async () => {
    const controller = new AbortController();
    const { gitExecFn } = makeFakeGit((args, index) => {
      if (args.includes("--check")) {
        controller.abort();
      }
      return { exitCode: 0 };
    });
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({
      proposal: makeProposal(), approvedPaths: ["existing.txt"], signal: controller.signal,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("aborted");
  });

  it("surfaces a temporary-directory cleanup failure as a warning without flipping success to failure", async () => {
    const { gitExecFn } = makeFakeGit((args, index) => {
      if (args[0] === "status" && index >= 3) return { exitCode: 0, stdout: " M existing.txt\n" };
      return { exitCode: 0 };
    });
    const rmFn = async () => {
      throw new Error("simulated cleanup failure");
    };
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn, rmFn: rmFn as never });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.changedFiles).toEqual(["existing.txt"]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/cleanup failed/i);
  });

  it("reports git_executable_error when the git binary cannot be spawned", async () => {
    const { gitExecFn } = makeFakeGit(() => ({ exitCode: 1, code: "ENOENT" }));
    const executor = new PatchExecutor({ workspaceRoot, gitExecFn });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("git_executable_error");
  });
});
