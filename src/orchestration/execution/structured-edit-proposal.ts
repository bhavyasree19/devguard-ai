import { z } from "zod";
import { extractStructuredJsonObject } from "../contracts/structured-json";

/**
 * Alternative to patch-proposal.ts's diff-based contract (Stage 4.6.7): the
 * model returns exact text replacements, never unified-diff syntax.
 * DEVGUARD constructs the diff itself (structured-edit-diff-builder.ts).
 * Initially supports only exact in-place text replacement within an
 * existing file — no file creation, deletion, or whole-file replacement.
 */

const MAX_TASK_ID_LENGTH = 200;
const MAX_FILE_PATH_LENGTH = 1024;
const MAX_EDITS = 20;
const MAX_TEXT_LENGTH = 50_000;
const MAX_EXPLANATION_LENGTH = 10_000;

const FilePathSchema = z.string().trim().min(1).max(MAX_FILE_PATH_LENGTH);

export const StructuredEditSchema = z
  .object({
    path: FilePathSchema,
    operation: z.literal("replace"),
    // Not trimmed: leading/trailing whitespace in oldText/newText is part
    // of the exact text being matched/substituted, not incidental.
    oldText: z.string().min(1).max(MAX_TEXT_LENGTH),
    newText: z.string().max(MAX_TEXT_LENGTH),
  })
  .strict();

export type StructuredEdit = z.infer<typeof StructuredEditSchema>;

export const StructuredEditProposalSchema = z
  .object({
    taskId: z.string().trim().min(1).max(MAX_TASK_ID_LENGTH),
    edits: z.array(StructuredEditSchema).min(1).max(MAX_EDITS),
    explanation: z.string().trim().min(1).max(MAX_EXPLANATION_LENGTH),
  })
  .strict()
  .superRefine((proposal, ctx) => {
    // One edit per file in this stage: simpler and sequence-independent
    // (no need to reason about whether a second edit on the same file
    // should apply before or after the first).
    const seenPaths = new Set<string>();
    for (const [index, edit] of proposal.edits.entries()) {
      if (seenPaths.has(edit.path)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate file edit for path "${edit.path}"`,
          path: ["edits", index, "path"],
        });
      }
      seenPaths.add(edit.path);
    }
  });

export type StructuredEditProposal = z.infer<typeof StructuredEditProposalSchema>;

export interface ParseStructuredEditProposalFailure {
  readonly ok: false;
  readonly reason: "malformed_json" | "schema_invalid";
  readonly detail: string;
}

export interface ParseStructuredEditProposalSuccess {
  readonly ok: true;
  readonly proposal: StructuredEditProposal;
}

/** Never throws. Accepts a plain object or one complete JSON Markdown fence; schema validation remains strict. */
export function parseStructuredEditProposal(
  rawText: string,
): ParseStructuredEditProposalSuccess | ParseStructuredEditProposalFailure {
  const extracted = extractStructuredJsonObject(rawText);
  if (!extracted.ok) {
    return {
      ok: false,
      reason: "malformed_json",
      detail: extracted.detail,
    };
  }

  const result = StructuredEditProposalSchema.safeParse(extracted.value);
  if (!result.success) {
    return {
      ok: false,
      reason: "schema_invalid",
      detail: result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
    };
  }

  return { ok: true, proposal: result.data };
}
