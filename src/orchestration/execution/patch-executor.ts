import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PatchProposal } from "./patch-proposal";
import { parseUnifiedDiff } from "./unified-diff-parser";
import { validatePatch, type PatchValidationFailureReason } from "./patch-validator";
import { assertSafeCandidateWorktree, type SafeCandidateWorktreeOptions } from "./worktree-safety";

/**
 * Extended default protected-path list for actual patch APPLICATION
 * (stricter than patch-validator.ts's own DEFAULT_PROTECTED_PATHS, which
 * callers of validatePatch may still use unmodified for validation-only
 * use cases).
 */
export const EXECUTOR_PROTECTED_PATHS: readonly string[] = [
  ".git",
  "node_modules",
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "tirion-settings.toml",
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.test",
  ".github",
  "secrets",
  ".secrets",
];

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_GIT_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Matches the callback signature of Node's real `child_process.execFile` — the default value IS that function. */
export type GitExecFn = (
  file: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly timeout: number;
    readonly signal?: AbortSignal;
    readonly maxBuffer: number;
    readonly windowsHide: boolean;
    readonly encoding: "utf8";
  },
  callback: (
    error: (Error & { code?: number | string; signal?: string | null; killed?: boolean }) | null,
    stdout: string,
    stderr: string,
  ) => void,
) => void;

interface GitRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly spawnError: boolean;
}

export type PatchExecutionFailureReason =
  | "missing_approved_paths"
  | "worktree_invalid"
  | PatchValidationFailureReason
  | "stale_patch"
  | "check_failed"
  | "apply_failed"
  | "worktree_changed_concurrently"
  | "no_op_patch"
  | "actual_diff_mismatch"
  | "timeout"
  | "aborted"
  | "git_executable_error";

export interface ApplyPatchRequest {
  readonly proposal: PatchProposal;
  /** Required, independently supplied. Never defaults to proposal.filesChanged. */
  readonly approvedPaths: readonly string[];
  readonly signal?: AbortSignal;
}

export type PatchExecutionResult =
  | {
    readonly ok: true;
    readonly changedFiles: readonly string[];
    readonly warnings: readonly string[];
  }
  | {
    readonly ok: false;
    readonly reason: PatchExecutionFailureReason;
    readonly detail: string;
    readonly warnings: readonly string[];
    /** Populated only for "actual_diff_mismatch": what really changed, for the caller to inspect/dispose of. */
    readonly actualChangedFiles?: readonly string[];
  };

export interface PatchExecutorOptions extends SafeCandidateWorktreeOptions {
  readonly workspaceRoot: string;
  readonly gitExecutable?: string;
  readonly protectedPaths?: readonly string[];
  readonly maxPatchBytes?: number;
  readonly maxFilesChanged?: number;
  readonly timeoutMs?: number;
  readonly tempDirBase?: string;
  readonly gitExecFn?: GitExecFn;
  /** Injectable for deterministic cleanup-failure tests; defaults to the real fs/promises rm. */
  readonly rmFn?: typeof rm;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

/** Parses `git status --porcelain` output into path -> two-letter status code. */
function parsePorcelainStatus(output: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const line of output.split(/\r\n|\n/)) {
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    // A rename entry is "R  old -> new"; take the destination path.
    const rest = line.slice(3);
    const arrowIndex = rest.indexOf(" -> ");
    const path = arrowIndex === -1 ? rest : rest.slice(arrowIndex + 4);
    entries.set(path, code);
  }
  return entries;
}

/** Paths whose status differs between two porcelain snapshots — the real, ground-truth set of changes. */
function diffStatus(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [path, code] of after) {
    if (before.get(path) !== code) changed.push(path);
  }
  for (const path of before.keys()) {
    if (!after.has(path)) changed.push(path);
  }
  return [...new Set(changed)].sort((left, right) => left.localeCompare(right));
}

function statusMapsEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [path, code] of a) {
    if (b.get(path) !== code) return false;
  }
  return true;
}

const STALE_PATCH_MARKERS = [
  "patch does not apply",
  "patch failed",
  "does not match",
  "already exists in working directory",
];

/**
 * Applies an already-validated PatchProposal to a candidate worktree, via
 * `git apply`, as the sole writer — the model never runs a command or
 * touches a file directly. Every step re-verifies rather than trusting an
 * earlier caller's validation: worktree/branch identity, the patch itself
 * (fresh `validatePatch` call, with an independently supplied
 * `approvedPaths` — never the proposal's own `filesChanged`), and the
 * worktree's own git status, twice, before ever writing anything.
 *
 * `git` is invoked only via `execFile` (never `exec`, never a shell
 * string, never `shell: true`) with a fixed argument array, explicit cwd,
 * bounded output (`maxBuffer`), and a timeout — the same discipline
 * `TirionCodingBackend` already applies to the `tirion` binary.
 */
export class PatchExecutor {
  private readonly workspaceRoot: string;
  private readonly gitExecutable: string;
  private readonly disallowedBranches: readonly string[] | undefined;
  private readonly repositoryRoot: string | undefined;
  private readonly protectedPaths: readonly string[];
  private readonly maxPatchBytes: number | undefined;
  private readonly maxFilesChanged: number | undefined;
  private readonly timeoutMs: number;
  private readonly tempDirBase: string;
  private readonly gitExecFn: GitExecFn;
  private readonly rmFn: typeof rm;

  constructor(options: PatchExecutorOptions) {
    this.workspaceRoot = options.workspaceRoot;
    this.disallowedBranches = options.disallowedBranches;
    this.repositoryRoot = options.repositoryRoot;
    assertSafeCandidateWorktree(this.workspaceRoot, {
      disallowedBranches: this.disallowedBranches,
      repositoryRoot: this.repositoryRoot,
    });

    this.gitExecutable = options.gitExecutable ?? "git";
    this.protectedPaths = options.protectedPaths ?? EXECUTOR_PROTECTED_PATHS;
    this.maxPatchBytes = options.maxPatchBytes;
    this.maxFilesChanged = options.maxFilesChanged;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.tempDirBase = options.tempDirBase ?? tmpdir();
    this.gitExecFn = options.gitExecFn ?? (execFile as unknown as GitExecFn);
    this.rmFn = options.rmFn ?? rm;
  }

  async applyPatch(request: ApplyPatchRequest): Promise<PatchExecutionResult> {
    const warnings: string[] = [];
    const fail = (reason: PatchExecutionFailureReason, detail: string): PatchExecutionResult =>
      ({ ok: false, reason, detail, warnings });

    if (!request.approvedPaths || request.approvedPaths.length === 0) {
      return fail("missing_approved_paths", "approvedPaths must be explicitly supplied and non-empty");
    }
    if (request.signal?.aborted) return fail("aborted", "Aborted before execution started");

    try {
      assertSafeCandidateWorktree(this.workspaceRoot, {
        disallowedBranches: this.disallowedBranches,
        repositoryRoot: this.repositoryRoot,
      });
    } catch (error) {
      return fail("worktree_invalid", errorMessage(error));
    }

    // Step 3: baseline, before touching anything.
    const baseline = await this.gitStatus(request.signal);
    if (!baseline.ok) return fail("git_executable_error", baseline.detail);
    if (request.signal?.aborted) return fail("aborted", "Aborted after capturing the baseline status");

    // Step 5: revalidate fresh — never trust an earlier validation call.
    const validation = validatePatch(request.proposal, {
      workspaceRoot: this.workspaceRoot,
      taskId: request.proposal.taskId,
      approvedPaths: request.approvedPaths,
      protectedPaths: this.protectedPaths,
      maxPatchBytes: this.maxPatchBytes,
      maxFilesChanged: this.maxFilesChanged,
    });
    if (!validation.ok) return fail(validation.reason, validation.detail);

    const parsed = parseUnifiedDiff(request.proposal.diff);
    if (!parsed.ok) return fail(parsed.reason, parsed.detail); // defensive; validatePatch already parsed successfully

    if (request.signal?.aborted) return fail("aborted", "Aborted after revalidation");

    // Step 6: has the worktree moved since the baseline snapshot above?
    const statusBeforeApply = await this.gitStatus(request.signal);
    if (!statusBeforeApply.ok) return fail("git_executable_error", statusBeforeApply.detail);
    if (!statusMapsEqual(baseline.entries, statusBeforeApply.entries)) {
      return fail(
        "worktree_changed_concurrently",
        "The worktree's git status changed between the initial baseline and immediately before patch application",
      );
    }

    let tempDir: string | undefined;
    try {
      // Step 7: write the patch to a securely created temp file.
      tempDir = await mkdtemp(join(this.tempDirBase, "devguard-patch-"));
      const tempFile = join(tempDir, "patch.diff");
      // Real `git apply` rejects a patch file with no trailing newline as
      // "corrupt patch" (verified live) even though parseUnifiedDiff/
      // validatePatch are intentionally more lenient about it — so the
      // temp file written to disk always ends with one, regardless of
      // whether the proposal's own diff text happens to.
      const patchFileContent = request.proposal.diff.endsWith("\n")
        ? request.proposal.diff
        : `${request.proposal.diff}\n`;
      await writeFile(tempFile, patchFileContent, { encoding: "utf8", mode: 0o600 });

      if (request.signal?.aborted) return fail("aborted", "Aborted after writing the temporary patch file");

      // Step 8: git apply --check.
      const check = await this.runGit(["apply", "--check", tempFile], request.signal);
      if (check.aborted) return fail("aborted", "Aborted during git apply --check");
      if (check.timedOut) return fail("timeout", `git apply --check timed out after ${this.timeoutMs}ms`);
      if (check.spawnError) return fail("git_executable_error", check.stderr);
      if (check.exitCode !== 0) {
        const combined = `${check.stdout}\n${check.stderr}`.toLowerCase();
        const stale = STALE_PATCH_MARKERS.some((marker) => combined.includes(marker));
        return fail(
          stale ? "stale_patch" : "check_failed",
          `git apply --check failed (exit ${check.exitCode}): ${truncate(`${check.stdout}${check.stderr}`, 2000)}`,
        );
      }

      // Step 9: apply for real, only now.
      const apply = await this.runGit(["apply", tempFile], request.signal);
      if (apply.aborted) return fail("aborted", "Aborted during git apply");
      if (apply.timedOut) return fail("timeout", `git apply timed out after ${this.timeoutMs}ms`);
      if (apply.spawnError) return fail("git_executable_error", apply.stderr);
      if (apply.exitCode !== 0) {
        return fail(
          "apply_failed",
          `git apply failed (exit ${apply.exitCode}) despite a successful --check: ${truncate(`${apply.stdout}${apply.stderr}`, 2000)}`,
        );
      }

      // Step 10/11: independent ground-truth re-inspection. Never trust
      // exit code 0 alone — compare real git status before vs after.
      const after = await this.gitStatus(request.signal);
      if (!after.ok) return fail("git_executable_error", after.detail);

      const changedFiles = diffStatus(statusBeforeApply.entries, after.entries);

      if (changedFiles.length === 0) {
        return fail("no_op_patch", "git apply succeeded but no actual filesystem change was detected");
      }

      const expected = new Set(validation.touchedFiles);
      const actual = new Set(changedFiles);
      const matches = expected.size === actual.size && [...expected].every((path) => actual.has(path));
      if (!matches) {
        return {
          ok: false,
          reason: "actual_diff_mismatch",
          detail: `Actual changed files [${changedFiles.join(", ")}] do not match the authorized files [${[...expected].join(", ")}]`,
          warnings,
          actualChangedFiles: changedFiles,
        };
      }

      return { ok: true, changedFiles, warnings };
    } finally {
      if (tempDir) {
        try {
          await this.rmFn(tempDir, { recursive: true, force: true });
        } catch (error) {
          warnings.push(`Temporary directory cleanup failed for "${tempDir}": ${errorMessage(error)}`);
        }
      }
    }
  }

  private async gitStatus(
    signal?: AbortSignal,
  ): Promise<{ ok: true; entries: Map<string, string> } | { ok: false; detail: string }> {
    const result = await this.runGit(["status", "--porcelain"], signal);
    if (result.aborted || result.timedOut || result.spawnError || result.exitCode !== 0) {
      return { ok: false, detail: `git status --porcelain failed: ${truncate(result.stderr, 1000)}` };
    }
    return { ok: true, entries: parsePorcelainStatus(result.stdout) };
  }

  private runGit(args: readonly string[], signal?: AbortSignal): Promise<GitRunResult> {
    return new Promise((resolvePromise) => {
      this.gitExecFn(
        this.gitExecutable,
        args,
        {
          cwd: this.workspaceRoot,
          timeout: this.timeoutMs,
          signal,
          maxBuffer: MAX_GIT_OUTPUT_BYTES,
          windowsHide: true,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolvePromise({ exitCode: 0, stdout, stderr, timedOut: false, aborted: false, spawnError: false });
            return;
          }
          const aborted = Boolean(signal?.aborted) || error.code === "ABORT_ERR";
          const timedOut = !aborted && error.killed === true;
          const exitCode = typeof error.code === "number" ? error.code : -1;
          const spawnError = !aborted && !timedOut && exitCode === -1;
          resolvePromise({ exitCode, stdout: stdout ?? "", stderr: stderr ?? error.message, timedOut, aborted, spawnError });
        },
      );
    });
  }
}
