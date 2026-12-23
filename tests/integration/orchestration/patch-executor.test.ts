import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PatchExecutor } from "../../../src/orchestration/execution/patch-executor";
import type { PatchProposal } from "../../../src/orchestration/execution/patch-proposal";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

/** Normalizes CRLF to LF; this git installation has core.autocrlf enabled, which is an environment artifact, not something PatchExecutor controls. */
function readTextNormalized(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

function makeProposal(overrides: Partial<PatchProposal> = {}): PatchProposal {
  return {
    taskId: "TASK-1",
    filesChanged: ["existing.txt"],
    diff: ["--- a/existing.txt", "+++ b/existing.txt", "@@ -1,2 +1,2 @@", " line1", "-old line", "+new line"].join("\n"),
    explanation: "Updated existing.txt.",
    assumptions: [],
    risks: [],
    ...overrides,
  };
}

describe("PatchExecutor — real disposable git repositories", () => {
  let root: string;
  let repoDir: string;
  let worktreeDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "devguard-patch-executor-integration-"));
    repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    git(["init", "-q", "-b", "trunk"], repoDir);
    git(["config", "user.email", "test@example.com"], repoDir);
    git(["config", "user.name", "Test"], repoDir);
    writeFileSync(join(repoDir, "existing.txt"), "line1\nold line\n", "utf8");
    git(["add", "existing.txt"], repoDir);
    git(["commit", "-q", "-m", "init"], repoDir);

    worktreeDir = join(root, "worktree");
    git(["worktree", "add", "-b", "feature/x", worktreeDir, "trunk"], repoDir);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("1. applies a valid single-file modification for real", async () => {
    const executor = new PatchExecutor({ workspaceRoot: worktreeDir });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result).toEqual({ ok: true, changedFiles: ["existing.txt"], warnings: [] });
    expect(readTextNormalized(join(worktreeDir, "existing.txt"))).toBe("line1\nnew line\n");
    expect(git(["diff", "--name-only"], worktreeDir).trim()).toBe("existing.txt");
  });

  it("2. applies a valid file-creation patch for real", async () => {
    const executor = new PatchExecutor({ workspaceRoot: worktreeDir });
    const proposal = makeProposal({
      filesChanged: ["brand-new.txt"],
      diff: ["--- /dev/null", "+++ b/brand-new.txt", "@@ -0,0 +1 @@", "+hello world"].join("\n"),
    });

    const result = await executor.applyPatch({ proposal, approvedPaths: ["brand-new.txt"] });

    expect(result).toEqual({ ok: true, changedFiles: ["brand-new.txt"], warnings: [] });
    expect(readTextNormalized(join(worktreeDir, "brand-new.txt"))).toBe("hello world\n");
    expect(git(["status", "--porcelain"], worktreeDir).trim()).toBe("?? brand-new.txt");
  });

  it("3. applies a valid file-deletion patch for real", async () => {
    const executor = new PatchExecutor({ workspaceRoot: worktreeDir });
    const proposal = makeProposal({
      filesChanged: ["existing.txt"],
      diff: ["--- a/existing.txt", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-line1", "-old line"].join("\n"),
    });

    const result = await executor.applyPatch({ proposal, approvedPaths: ["existing.txt"] });

    expect(result).toEqual({ ok: true, changedFiles: ["existing.txt"], warnings: [] });
    expect(git(["status", "--porcelain"], worktreeDir).trim()).toBe("D existing.txt");
  });

  it("4. rejects a stale patch whose context no longer matches the real file", async () => {
    // The file is modified AFTER the proposal's diff was generated, before application.
    writeFileSync(join(worktreeDir, "existing.txt"), "a totally different file\n", "utf8");
    const executor = new PatchExecutor({ workspaceRoot: worktreeDir });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(["stale_patch", "check_failed"]).toContain(result.reason);
    // Nothing must have been written despite the failed attempt.
    expect(readFileSync(join(worktreeDir, "existing.txt"), "utf8")).toBe("a totally different file\n");
  });

  it("5. never attributes a pre-existing untracked file to this execution", async () => {
    writeFileSync(join(worktreeDir, "pre-existing-untracked.txt"), "nothing to do with this patch\n", "utf8");
    const executor = new PatchExecutor({ workspaceRoot: worktreeDir });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result).toEqual({ ok: true, changedFiles: ["existing.txt"], warnings: [] });
  });

  it("6. never attributes a pre-existing modification (to a different file) to this execution", async () => {
    writeFileSync(join(worktreeDir, "existing2.txt"), "second file\n", "utf8");
    git(["add", "existing2.txt"], worktreeDir);
    git(["commit", "-q", "-m", "add second file"], worktreeDir);
    writeFileSync(join(worktreeDir, "existing2.txt"), "second file, already dirty before this run\n", "utf8");

    const executor = new PatchExecutor({ workspaceRoot: worktreeDir });
    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result).toEqual({ ok: true, changedFiles: ["existing.txt"], warnings: [] });
    // The pre-existing dirty file is still dirty, untouched by us, and correctly excluded above.
    expect(readFileSync(join(worktreeDir, "existing2.txt"), "utf8")).toBe("second file, already dirty before this run\n");
  });

  it("7. never commits or pushes: history is identical before and after a successful apply", async () => {
    const beforeLog = git(["log", "--oneline", "feature/x"], worktreeDir).trim();
    const executor = new PatchExecutor({ workspaceRoot: worktreeDir });

    const result = await executor.applyPatch({ proposal: makeProposal(), approvedPaths: ["existing.txt"] });

    expect(result.ok).toBe(true);
    const afterLog = git(["log", "--oneline", "feature/x"], worktreeDir).trim();
    expect(afterLog).toBe(beforeLog);
    expect(git(["remote"], worktreeDir).trim()).toBe(""); // no remote exists at all; push is structurally impossible
  });

  it("rejects out-of-scope and protected paths against a real worktree, with zero filesystem effect", async () => {
    writeFileSync(join(worktreeDir, "package.json"), "{}\n", "utf8");
    git(["add", "package.json"], worktreeDir);
    git(["commit", "-q", "-m", "add manifest"], worktreeDir);

    const executor = new PatchExecutor({ workspaceRoot: worktreeDir });
    const proposal = makeProposal({
      filesChanged: ["package.json"],
      diff: ["--- a/package.json", "+++ b/package.json", "@@ -1 +1 @@", "-{}", "+{\"x\":1}"].join("\n"),
    });

    const result = await executor.applyPatch({ proposal, approvedPaths: ["package.json"] });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("protected_path");
    expect(git(["status", "--porcelain"], worktreeDir).trim()).toBe("");
  });
});
