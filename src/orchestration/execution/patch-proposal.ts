import { z } from "zod";

/**
 * The structured JSON contract Omega/Qwen is prompted to produce in place of
 * native tool calling (Stage 4.6.3). This schema is the ONLY authority for
 * "is this a syntactically valid proposal" — `filesChanged` is never trusted
 * as the authoritative list of touched paths on its own; PatchValidator
 * (patch-validator.ts) cross-checks it against the parsed diff.
 */

const MAX_TASK_ID_LENGTH = 200;
const MAX_FILE_PATH_LENGTH = 1024;
const MAX_FILES_CHANGED = 50;
const MAX_DIFF_BYTES = 1_000_000;
const MAX_EXPLANATION_LENGTH = 10_000;
const MAX_NOTE_LENGTH = 2_000;
const MAX_NOTES_PER_ARRAY = 50;

const FilePathSchema = z.string().trim().min(1).max(MAX_FILE_PATH_LENGTH);

export const PatchProposalSchema = z
  .object({
    taskId: z.string().trim().min(1).max(MAX_TASK_ID_LENGTH),
    filesChanged: z.array(FilePathSchema).min(1).max(MAX_FILES_CHANGED),
    diff: z.string().trim().min(1).max(MAX_DIFF_BYTES),
    explanation: z.string().trim().min(1).max(MAX_EXPLANATION_LENGTH),
    assumptions: z.array(z.string().trim().min(1).max(MAX_NOTE_LENGTH)).max(MAX_NOTES_PER_ARRAY),
    risks: z.array(z.string().trim().min(1).max(MAX_NOTE_LENGTH)).max(MAX_NOTES_PER_ARRAY),
  })
  .strict()
  .superRefine((proposal, ctx) => {
    const seen = new Set<string>();
    for (const [index, path] of proposal.filesChanged.entries()) {
      if (seen.has(path)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate file path in filesChanged: "${path}"`,
          path: ["filesChanged", index],
        });
      }
      seen.add(path);
    }
  });

export type PatchProposal = z.infer<typeof PatchProposalSchema>;

export interface ParsePatchProposalFailure {
  readonly ok: false;
  readonly reason: "malformed_json" | "schema_invalid";
  readonly detail: string;
}

export interface ParsePatchProposalSuccess {
  readonly ok: true;
  readonly proposal: PatchProposal;
}

/**
 * Parses and schema-validates a model's raw text reply. Never throws; a
 * non-JSON reply or a schema violation is reported as a typed failure, the
 * same discipline every backend in this project already applies to model
 * output.
 */
export function parsePatchProposal(
  rawText: string,
): ParsePatchProposalSuccess | ParsePatchProposalFailure {
  let candidate: unknown;
  try {
    candidate = JSON.parse(rawText);
  } catch (error) {
    return {
      ok: false,
      reason: "malformed_json",
      detail: `Model reply was not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const result = PatchProposalSchema.safeParse(candidate);
  if (!result.success) {
    return {
      ok: false,
      reason: "schema_invalid",
      detail: result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
    };
  }

  return { ok: true, proposal: result.data };
}
