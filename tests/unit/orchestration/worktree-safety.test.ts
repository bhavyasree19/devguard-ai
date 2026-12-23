import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DevguardAiRepositoryNotAllowedError,
  DisallowedBranchError,
  NotAnIsolatedWorktreeError,
  assertIsolatedWorktree,
  assertNotDevguardAiRepository,
  assertNotOnDisallowedBranch,
  assertSafeCandidateWorktree,
  readWorktreeBranch,
  resolveDevguardAiRepositoryRoot,
} from "../../../src/orchestration/execution/worktree-safety";

function makeFakeWorktree(root: string, branch: string | null): string {
  const worktreeDir = join(root, "worktree");
  const gitDir = join(root, "gitdir-for-worktree");
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(worktreeDir, ".git"), `gitdir: ${gitDir}\n`, "utf8");
  writeFileSync(join(gitDir, "HEAD"), branch ? `ref: refs/heads/${branch}\n` : "deadbeef\n", "utf8");
  return worktreeDir;
}

describe("worktree-safety", () => {
  let temporaryDirectory: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-worktree-safety-"));
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  describe("assertIsolatedWorktree", () => {
    it("accepts a genuine linked-worktree .git file", () => {
      const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
      expect(() => assertIsolatedWorktree(worktree)).not.toThrow();
    });

    it("rejects a directory with a .git DIRECTORY (main checkout shape)", () => {
      const dir = join(temporaryDirectory, "main-like");
      mkdirSync(join(dir, ".git"), { recursive: true });
      expect(() => assertIsolatedWorktree(dir)).toThrow(NotAnIsolatedWorktreeError);
    });

    it("rejects a directory with no .git at all", () => {
      const dir = join(temporaryDirectory, "plain");
      mkdirSync(dir, { recursive: true });
      expect(() => assertIsolatedWorktree(dir)).toThrow(NotAnIsolatedWorktreeError);
    });
  });

  describe("readWorktreeBranch / assertNotOnDisallowedBranch", () => {
    it("reads the branch from the worktree's own HEAD file", () => {
      const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
      expect(readWorktreeBranch(worktree)).toBe("feature/x");
    });

    it("returns null for a detached HEAD", () => {
      const worktree = makeFakeWorktree(temporaryDirectory, null);
      expect(readWorktreeBranch(worktree)).toBeNull();
    });

    it("rejects main and master by default", () => {
      expect(() => assertNotOnDisallowedBranch(makeFakeWorktree(temporaryDirectory, "main")))
        .toThrow(DisallowedBranchError);
    });

    it("accepts a feature branch", () => {
      const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
      expect(() => assertNotOnDisallowedBranch(worktree)).not.toThrow();
    });
  });

  describe("assertNotDevguardAiRepository", () => {
    it("rejects a workspace equal to the given repository root", () => {
      expect(() => assertNotDevguardAiRepository(temporaryDirectory, temporaryDirectory))
        .toThrow(DevguardAiRepositoryNotAllowedError);
    });

    it("rejects a workspace nested inside the given repository root", () => {
      const nested = join(temporaryDirectory, "src", "orchestration");
      mkdirSync(nested, { recursive: true });
      expect(() => assertNotDevguardAiRepository(nested, temporaryDirectory))
        .toThrow(DevguardAiRepositoryNotAllowedError);
    });

    it("accepts a workspace outside the given repository root", () => {
      const other = mkdtempSync(join(tmpdir(), "devguard-elsewhere-"));
      try {
        expect(() => assertNotDevguardAiRepository(other, temporaryDirectory)).not.toThrow();
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    it("the default repository root actually resolves to this repository (sanity check)", () => {
      const root = resolveDevguardAiRepositoryRoot();
      expect(existsSync(join(root, "package.json"))).toBe(true);
      expect(existsSync(join(root, "src", "orchestration"))).toBe(true);
    });

    it("rejects devguard-ai's own repository by default (using the real resolved root)", () => {
      const root = resolveDevguardAiRepositoryRoot();
      const insideRepo = join(root, "src");
      expect(() => assertNotDevguardAiRepository(insideRepo)).toThrow(DevguardAiRepositoryNotAllowedError);
    });
  });

  describe("assertSafeCandidateWorktree", () => {
    it("accepts a worktree that passes every check", () => {
      const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
      expect(() => assertSafeCandidateWorktree(worktree)).not.toThrow();
    });

    it("rejects via the branch check even when isolation passes", () => {
      const worktree = makeFakeWorktree(temporaryDirectory, "master");
      expect(() => assertSafeCandidateWorktree(worktree)).toThrow(DisallowedBranchError);
    });

    it("rejects via the devguard-ai-repository check when given an explicit matching root", () => {
      const worktree = makeFakeWorktree(temporaryDirectory, "feature/x");
      expect(() => assertSafeCandidateWorktree(worktree, { repositoryRoot: temporaryDirectory }))
        .toThrow(DevguardAiRepositoryNotAllowedError);
    });
  });
});
