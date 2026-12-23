import type { PatchProposal } from "./patch-proposal";
import { parseUnifiedDiff, type DiffParseFailureReason } from "./unified-diff-parser";
import {
  authorizePath,
  DEFAULT_PROTECTED_PATHS,
  type PathAuthorizationFailureReason,
} from "./path-authorization";

const DEFAULT_MAX_PATCH_BYTES = 100_000;
const DEFAULT_MAX_FILES_CHANGED = 10;

export type PatchValidationFailureReason =
  | "task_id_mismatch"
  | "oversized_patch"
  | "excessive_file_count"
  | "files_changed_mismatch"
  | DiffParseFailureReason
  | PathAuthorizationFailureReason;

export interface PatchValidationContext {
  readonly workspaceRoot: string;
  readonly taskId: string;
  /** Independently-sourced task scope, if the caller has one; defaults to the proposal's own filesChanged. */
  readonly approvedPaths?: readonly string[];
  readonly protectedPaths?: readonly string[];
  readonly maxPatchBytes?: number;
  readonly maxFilesChanged?: number;
}

export type PatchValidationResult =
  | { readonly ok: true; readonly touchedFiles: readonly string[] }
  | { readonly ok: false; readonly reason: PatchValidationFailureReason; readonly detail: string };

function fail(reason: PatchValidationFailureReason, detail: string): PatchValidationResult {
  return { ok: false, reason, detail };
}

/**
 * Deterministic, side-effect-free semantic/security validation of an
 * already schema-valid PatchProposal (see patch-proposal.ts for the schema
 * layer). Never writes a file, never spawns git, never touches network —
 * only reads (via authorizePath's existsSync/realpath calls).
 *
 * `filesChanged` is never trusted on its own: it is cross-checked against
 * the diff's own parsed headers, in both directions, before any path
 * authorization happens.
 */
export function validatePatch(
  proposal: PatchProposal,
  context: PatchValidationContext,
): PatchValidationResult {
  if (proposal.taskId !== context.taskId) {
    return fail("task_id_mismatch", `Proposal taskId "${proposal.taskId}" does not match expected "${context.taskId}"`);
  }

  const maxBytes = context.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;
  const diffBytes = Buffer.byteLength(proposal.diff, "utf8");
  if (diffBytes > maxBytes) {
    return fail("oversized_patch", `Diff is ${diffBytes} bytes, exceeding the limit of ${maxBytes} bytes`);
  }

  const parsed = parseUnifiedDiff(proposal.diff);
  if (!parsed.ok) {
    return fail(parsed.reason, parsed.detail);
  }

  const maxFiles = context.maxFilesChanged ?? DEFAULT_MAX_FILES_CHANGED;
  if (parsed.files.length > maxFiles) {
    return fail("excessive_file_count", `Diff touches ${parsed.files.length} files, exceeding the limit of ${maxFiles}`);
  }

  const diffTouchedPaths = parsed.files.map((file) => file.newPath ?? file.oldPath!);
  const diffSet = new Set(diffTouchedPaths);
  const declaredSet = new Set(proposal.filesChanged);

  for (const path of diffSet) {
    if (!declaredSet.has(path)) {
      return fail("files_changed_mismatch", `Diff touches undeclared path "${path}" (not present in filesChanged)`);
    }
  }
  for (const path of declaredSet) {
    if (!diffSet.has(path)) {
      return fail("files_changed_mismatch", `Declared path "${path}" has no corresponding section in the diff`);
    }
  }

  const approvedPaths = context.approvedPaths ?? proposal.filesChanged;
  const protectedPaths = context.protectedPaths ?? DEFAULT_PROTECTED_PATHS;

  for (const file of parsed.files) {
    const target = file.newPath ?? file.oldPath!;
    const authResult = authorizePath(target, {
      workspaceRoot: context.workspaceRoot,
      mustExist: !file.isCreation,
      protectedPaths,
      approvedPaths,
    });
    if (!authResult.ok) {
      return fail(authResult.reason, authResult.detail);
    }
  }

  return { ok: true, touchedFiles: diffTouchedPaths };
}
