/**
 * Deterministically builds a unified diff for one exact-text replacement,
 * given the full original file content and the exact (already verified
 * unique) oldText match. DEVGUARD constructs this itself — the model never
 * produces diff syntax. The output is designed to be accepted by both
 * unified-diff-parser.ts (Stage 4.6.4) and real `git apply` (verified live
 * in the integration tests below), including a correct
 * "\ No newline at end of file" marker when applicable.
 */

const CONTEXT_LINES = 3;

export interface ReplacementHunkPlan {
  /** 1-based line number in the ORIGINAL file where the affected block (not its leading context) starts. */
  readonly startLine: number;
  readonly oldLines: readonly string[];
  readonly newLines: readonly string[];
  readonly oldEndsWithNewline: boolean;
  readonly newEndsWithNewline: boolean;
  /** Unchanged lines immediately preceding the affected block, oldest first; bounded by file start. */
  readonly beforeContext: readonly string[];
  /** Unchanged lines immediately following the affected block; bounded by file end. */
  readonly afterContext: readonly string[];
}

/**
 * Strips a trailing "\r" from one extracted line. A CRLF source file's lines
 * are split on "\n" alone, which otherwise leaves a stray "\r" embedded at
 * the end of each line's text. Real `git diff` never embeds that "\r" either
 * (verified live): the git object database stores CRLF files as LF, and
 * `git apply` re-introduces CRLF on checkout itself. An embedded "\r" here
 * would also run straight into Zod's `PatchProposalSchema.diff.trim()`
 * (patch-proposal.ts, unmodified) eating it off the very last line of the
 * whole diff, silently corrupting that line's content — so it must never be
 * emitted in the first place, not just for the last line but for any line.
 */
function stripTrailingCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** Up to `maxLines` whole lines immediately before `boundaryStart` (which is always a line-start offset, or 0). */
function linesImmediatelyBefore(content: string, boundaryStart: number, maxLines: number): string[] {
  if (boundaryStart === 0) return [];
  const prefix = content.slice(0, boundaryStart); // ends with "\n" since boundaryStart > 0 is always right after one
  const lines = prefix.split("\n");
  lines.pop(); // drop the trailing "" produced by the trailing "\n"
  return lines.slice(-maxLines).map(stripTrailingCarriageReturn);
}

/**
 * Up to `maxLines` whole lines immediately after the "\n" at `terminatingNewlineIndex`
 * (the newline that ends the affected block's last line). Also reports whether the
 * included lines reach the real end of file without a final trailing newline — the
 * only case callers need to emit a "\ No newline at end of file" marker for this side.
 */
function linesImmediatelyAfter(
  content: string,
  terminatingNewlineIndex: number,
  maxLines: number,
): { lines: string[]; reachesEofWithoutNewline: boolean } {
  const suffix = content.slice(terminatingNewlineIndex + 1);
  if (suffix.length === 0) {
    return { lines: [], reachesEofWithoutNewline: false };
  }
  const suffixEndsWithNewline = suffix.endsWith("\n");
  const allLines = (suffixEndsWithNewline ? suffix.slice(0, -1) : suffix).split("\n");
  const truncated = allLines.length > maxLines;
  return {
    lines: allLines.slice(0, maxLines).map(stripTrailingCarriageReturn),
    reachesEofWithoutNewline: !truncated && !suffixEndsWithNewline,
  };
}

export class OldTextNotUniqueError extends Error {
  constructor(occurrences: number) {
    super(`oldText must occur exactly once; found ${occurrences} occurrence(s)`);
    this.name = "OldTextNotUniqueError";
  }
}

/** Counts non-overlapping literal occurrences of `needle` in `haystack`. */
export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

/**
 * Expands the exact oldText match to its enclosing whole line(s) (unified
 * diffs operate on lines, not characters), then plans the hunk: the
 * original lines to remove and the replacement lines to add, with correct
 * "no trailing newline" tracking for both sides.
 *
 * @throws OldTextNotUniqueError if oldText does not occur exactly once —
 *   callers must have already verified this via countOccurrences; this is
 *   a defensive re-check, not the primary enforcement point.
 */
export function planReplacementHunk(
  originalContent: string,
  oldText: string,
  newText: string,
): ReplacementHunkPlan {
  const occurrences = countOccurrences(originalContent, oldText);
  if (occurrences !== 1) {
    throw new OldTextNotUniqueError(occurrences);
  }

  const matchStart = originalContent.indexOf(oldText);
  const matchEnd = matchStart + oldText.length;

  const lineStart = originalContent.lastIndexOf("\n", matchStart - 1) + 1;
  const nextNewline = originalContent.indexOf("\n", matchEnd);
  const fileEndsWithinThisLine = nextNewline === -1;
  const lineEnd = fileEndsWithinThisLine ? originalContent.length : nextNewline;
  const linesEndWithNewline = !fileEndsWithinThisLine;

  const originalBlock = originalContent.slice(lineStart, lineEnd);
  const replacementBlock =
    originalContent.slice(lineStart, matchStart) + newText + originalContent.slice(matchEnd, lineEnd);

  const startLine = originalContent.slice(0, lineStart).split("\n").length;

  const beforeContext = linesImmediatelyBefore(originalContent, lineStart, CONTEXT_LINES);

  // git apply rejects most zero-context hunks by default (it requires at
  // least one unchanged anchor line unless --unidiff-zero is passed, which
  // we deliberately never pass) — verified empirically against real git in
  // the integration tests. Including real surrounding context, bounded by
  // the file's own edges, is what makes the constructed diff actually
  // applicable rather than just structurally well-formed.
  let afterContext: string[] = [];
  let oldEndsWithNewline = linesEndWithNewline;
  let newEndsWithNewline = linesEndWithNewline;
  if (!fileEndsWithinThisLine) {
    const after = linesImmediatelyAfter(originalContent, nextNewline, CONTEXT_LINES);
    afterContext = after.lines;
    oldEndsWithNewline = !after.reachesEofWithoutNewline;
    newEndsWithNewline = !after.reachesEofWithoutNewline;
  }

  return {
    startLine,
    oldLines: originalBlock.split("\n").map(stripTrailingCarriageReturn),
    newLines: replacementBlock.split("\n").map(stripTrailingCarriageReturn),
    oldEndsWithNewline,
    newEndsWithNewline,
    beforeContext,
    afterContext,
  };
}

function hunkToLines(plan: ReplacementHunkPlan): string[] {
  const hunkStartLine = plan.startLine - plan.beforeContext.length;
  const oldCount = plan.beforeContext.length + plan.oldLines.length + plan.afterContext.length;
  const newCount = plan.beforeContext.length + plan.newLines.length + plan.afterContext.length;

  const lines = [`@@ -${hunkStartLine},${oldCount} +${hunkStartLine},${newCount} @@`];
  for (const line of plan.beforeContext) lines.push(` ${line}`);

  const hasAfterContext = plan.afterContext.length > 0;
  plan.oldLines.forEach((line, index) => {
    lines.push(`-${line}`);
    if (!hasAfterContext && index === plan.oldLines.length - 1 && !plan.oldEndsWithNewline) {
      lines.push("\\ No newline at end of file");
    }
  });
  plan.newLines.forEach((line, index) => {
    lines.push(`+${line}`);
    if (!hasAfterContext && index === plan.newLines.length - 1 && !plan.newEndsWithNewline) {
      lines.push("\\ No newline at end of file");
    }
  });

  plan.afterContext.forEach((line, index) => {
    lines.push(` ${line}`);
    // Shared, unchanged content — the marker is emitted once, not once per side.
    if (hasAfterContext && index === plan.afterContext.length - 1 && !plan.oldEndsWithNewline) {
      lines.push("\\ No newline at end of file");
    }
  });
  return lines;
}

/** Builds one complete file section (---/+++/@@ hunk) for a single exact-text replacement. */
export function buildReplacementDiffSection(path: string, originalContent: string, oldText: string, newText: string): string {
  const plan = planReplacementHunk(originalContent, oldText, newText);
  return [`--- a/${path}`, `+++ b/${path}`, ...hunkToLines(plan)].join("\n");
}

/** Concatenates multiple single-file sections into one combined unified diff. */
export function buildCombinedUnifiedDiff(
  files: readonly { path: string; originalContent: string; oldText: string; newText: string }[],
): string {
  return files.map((file) => buildReplacementDiffSection(file.path, file.originalContent, file.oldText, file.newText)).join("\n");
}
