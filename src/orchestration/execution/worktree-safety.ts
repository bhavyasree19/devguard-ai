import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

/**
 * Shared, reusable safety checks for any backend that runs an external coding
 * agent against a candidate git worktree (TirionCodingBackend,
 * OmegaReadOnlyCodingBackend, and future write-capable backends). Extracted
 * from TirionCodingBackend's original guards without changing their
 * behavior — same checks, same error types, same semantics.
 */

export class NotAnIsolatedWorktreeError extends Error {
  constructor(workingDirectory: string, reason: string) {
    super(
      `Refusing to run in "${workingDirectory}": it is not a linked git worktree (${reason}). ` +
      "Coding backends only ever run inside a dedicated worktree, never the main checkout.",
    );
    this.name = "NotAnIsolatedWorktreeError";
  }
}

export class DisallowedBranchError extends Error {
  constructor(workingDirectory: string, branch: string) {
    super(
      `Refusing to run in "${workingDirectory}": its current branch "${branch}" is on the ` +
      "disallowed-branches list (protects against accidental main-branch modification).",
    );
    this.name = "DisallowedBranchError";
  }
}

/** Something unexpected (not a deliberate structural rejection) prevented verifying the worktree at all. */
export class UnverifiableWorktreeError extends Error {
  constructor(workingDirectory: string, cause: unknown) {
    super(
      `Refusing to run in "${workingDirectory}": its worktree status could not be verified (${
        cause instanceof Error ? cause.message : String(cause)
      }). Failing closed rather than assuming it is safe.`,
    );
    this.name = "UnverifiableWorktreeError";
  }
}

export class DevguardAiRepositoryNotAllowedError extends Error {
  constructor(workingDirectory: string, repositoryRoot: string) {
    super(
      `Refusing to run in "${workingDirectory}": it is inside the DEVGUARD AI repository itself ` +
      `("${repositoryRoot}"). Coding backends must only ever target a separately created candidate worktree.`,
    );
    this.name = "DevguardAiRepositoryNotAllowedError";
  }
}

export const DEFAULT_DISALLOWED_BRANCHES = ["main", "master"] as const;

/** This module lives at <repoRoot>/src/orchestration/execution/worktree-safety.ts (or dist/orchestration/execution after build). */
export function resolveDevguardAiRepositoryRoot(): string {
  return resolve(__dirname, "..", "..", "..");
}

/** Standard git worktree layout: `.git` is a FILE (not a directory) containing `gitdir: <path>`. */
export function assertIsolatedWorktree(workingDirectory: string): void {
  const gitPath = join(workingDirectory, ".git");
  let exists: boolean;
  let stat: ReturnType<typeof lstatSync>;
  try {
    exists = existsSync(gitPath);
    if (!exists) {
      throw new NotAnIsolatedWorktreeError(workingDirectory, 'no ".git" entry was found');
    }
    stat = lstatSync(gitPath);
  } catch (error) {
    if (error instanceof NotAnIsolatedWorktreeError) throw error;
    throw new UnverifiableWorktreeError(workingDirectory, error);
  }

  if (!stat.isFile()) {
    throw new NotAnIsolatedWorktreeError(
      workingDirectory,
      '".git" is a directory, which means this is the main checkout, not a linked worktree',
    );
  }

  let gitFileContents: string;
  try {
    gitFileContents = readFileSync(gitPath, "utf8").trim();
  } catch (error) {
    throw new UnverifiableWorktreeError(workingDirectory, error);
  }
  if (!gitFileContents.startsWith("gitdir:")) {
    throw new NotAnIsolatedWorktreeError(workingDirectory, '".git" file does not point to a gitdir');
  }
}

/** Reads the worktree's current branch straight from its gitdir's HEAD file; returns null for a detached HEAD. */
export function readWorktreeBranch(workingDirectory: string): string | null {
  let gitFileContents: string;
  try {
    gitFileContents = readFileSync(join(workingDirectory, ".git"), "utf8").trim();
  } catch (error) {
    throw new UnverifiableWorktreeError(workingDirectory, error);
  }
  const gitDirPrefix = "gitdir:";
  if (!gitFileContents.startsWith(gitDirPrefix)) return null;
  const gitDirPath = gitFileContents.slice(gitDirPrefix.length).trim();
  if (!gitDirPath) return null;
  const gitDir = isAbsolute(gitDirPath) ? gitDirPath : join(workingDirectory, gitDirPath);
  const headPath = join(gitDir, "HEAD");
  if (!existsSync(headPath)) return null;
  let headContents: string;
  try {
    headContents = readFileSync(headPath, "utf8").trim();
  } catch (error) {
    throw new UnverifiableWorktreeError(workingDirectory, error);
  }
  const refPrefix = "ref: refs/heads/";
  if (!headContents.startsWith(refPrefix)) return null;
  const branch = headContents.slice(refPrefix.length).trim();
  return branch || null;
}

export function assertNotOnDisallowedBranch(
  workingDirectory: string,
  disallowed: readonly string[] = DEFAULT_DISALLOWED_BRANCHES,
): void {
  const branch = readWorktreeBranch(workingDirectory);
  if (branch && disallowed.includes(branch)) {
    throw new DisallowedBranchError(workingDirectory, branch);
  }
}

/** Rejects a workingDirectory that is the DEVGUARD AI repository itself, or anywhere inside it. */
export function assertNotDevguardAiRepository(
  workingDirectory: string,
  repositoryRoot: string = resolveDevguardAiRepositoryRoot(),
): void {
  const resolvedWorkspace = resolve(workingDirectory);
  const resolvedRepo = resolve(repositoryRoot);
  if (resolvedWorkspace === resolvedRepo || resolvedWorkspace.startsWith(resolvedRepo + sep)) {
    throw new DevguardAiRepositoryNotAllowedError(workingDirectory, resolvedRepo);
  }
}

export interface SafeCandidateWorktreeOptions {
  readonly disallowedBranches?: readonly string[];
  readonly repositoryRoot?: string;
}

/** Full safety contract for a candidate worktree: isolated, not on a disallowed branch, not devguard-ai itself. */
export function assertSafeCandidateWorktree(
  workingDirectory: string,
  options: SafeCandidateWorktreeOptions = {},
): void {
  assertIsolatedWorktree(workingDirectory);
  assertNotOnDisallowedBranch(workingDirectory, options.disallowedBranches ?? DEFAULT_DISALLOWED_BRANCHES);
  assertNotDevguardAiRepository(workingDirectory, options.repositoryRoot);
}

/** Resolves a path's real, symlink-free absolute form without throwing on a path that doesn't exist. */
export function tryRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}
