import { readFileSync } from "node:fs";
import type { StructuredEditProposal } from "./structured-edit-proposal";
import { countOccurrences } from "./structured-edit-diff-builder";
import {
  authorizePath,
  DEFAULT_PROTECTED_PATHS,
  type PathAuthorizationFailureReason,
} from "./path-authorization";

const DEFAULT_MAX_EDITS = 20;
const DEFAULT_MAX_TEXT_BYTES = 50_000;

export type StructuredEditValidationFailureReason =
  | "task_id_mismatch"
  | "excessive_edit_count"
  | "oversized_content"
  | "no_op_edit"
  | "file_not_found"
  | "missing_old_text_match"
  | "ambiguous_old_text_match"
  | PathAuthorizationFailureReason;

export interface StructuredEditValidationContext {
  readonly workspaceRoot: string;
  readonly taskId: string;
  /** Required, independently supplied — never defaults to any model-provided value. */
  readonly approvedPaths: readonly string[];
  readonly protectedPaths?: readonly string[];
  readonly maxEdits?: number;
  readonly maxTextBytes?: number;
}

export interface ValidatedFileEdit {
  readonly path: string;
  readonly originalContent: string;
  readonly oldText: string;
  readonly newText: string;
}

export type StructuredEditValidationResult =
  | { readonly ok: true; readonly files: readonly ValidatedFileEdit[] }
  | { readonly ok: false; readonly reason: StructuredEditValidationFailureReason; readonly detail: string };

function fail(reason: StructuredEditValidationFailureReason, detail: string): StructuredEditValidationResult {
  return { ok: false, reason, detail };
}

/**
 * Deterministic, read-only validation of a StructuredEditProposal against
 * the real current file content — never against a stale or assumed state.
 * Never writes a file, never spawns git. Reuses authorizePath
 * (path-authorization.ts, unmodified) for every path, exactly like
 * patch-validator.ts does.
 */
export function validateStructuredEditProposal(
  proposal: StructuredEditProposal,
  context: StructuredEditValidationContext,
): StructuredEditValidationResult {
  if (proposal.taskId !== context.taskId) {
    return fail("task_id_mismatch", `Proposal taskId "${proposal.taskId}" does not match expected "${context.taskId}"`);
  }

  const maxEdits = context.maxEdits ?? DEFAULT_MAX_EDITS;
  if (proposal.edits.length > maxEdits) {
    return fail("excessive_edit_count", `Proposal has ${proposal.edits.length} edits, exceeding the limit of ${maxEdits}`);
  }

  const maxTextBytes = context.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
  const protectedPaths = context.protectedPaths ?? DEFAULT_PROTECTED_PATHS;
  const files: ValidatedFileEdit[] = [];

  for (const edit of proposal.edits) {
    const oldBytes = Buffer.byteLength(edit.oldText, "utf8");
    const newBytes = Buffer.byteLength(edit.newText, "utf8");
    if (oldBytes > maxTextBytes || newBytes > maxTextBytes) {
      return fail(
        "oversized_content",
        `Edit for "${edit.path}" has oldText/newText of ${oldBytes}/${newBytes} bytes, exceeding the limit of ${maxTextBytes}`,
      );
    }

    if (edit.oldText === edit.newText) {
      return fail("no_op_edit", `Edit for "${edit.path}" has identical oldText and newText`);
    }

    const authorized = authorizePath(edit.path, {
      workspaceRoot: context.workspaceRoot,
      mustExist: true, // this stage only edits existing files — no creation/deletion
      protectedPaths,
      approvedPaths: context.approvedPaths,
    });
    if (!authorized.ok) {
      return fail(authorized.reason, authorized.detail);
    }

    let originalContent: string;
    try {
      originalContent = readFileSync(authorized.canonicalPath, "utf8");
    } catch (error) {
      return fail("file_not_found", `Could not read "${edit.path}": ${error instanceof Error ? error.message : String(error)}`);
    }

    const occurrences = countOccurrences(originalContent, edit.oldText);
    if (occurrences === 0) {
      return fail("missing_old_text_match", `oldText was not found in "${edit.path}"`);
    }
    if (occurrences > 1) {
      return fail(
        "ambiguous_old_text_match",
        `oldText occurs ${occurrences} times in "${edit.path}"; it must occur exactly once`,
      );
    }

    files.push({ path: edit.path, originalContent, oldText: edit.oldText, newText: edit.newText });
  }

  return { ok: true, files };
}
