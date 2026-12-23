import { isAbsolute } from "node:path";

/**
 * Dependency-free unified-diff parser. Pure text analysis — no filesystem
 * access, no git invocation, no side effects of any kind. Supports exactly
 * what Stage 4.6.4 requires (single/multi-file modification, creation and
 * deletion via `/dev/null`) and rejects everything else explicitly rather
 * than guessing or silently repairing a malformed diff.
 */

export type DiffParseFailureReason =
  | "empty_diff"
  | "no_file_sections"
  | "malformed_header"
  | "absolute_path"
  | "path_traversal"
  | "binary_patch"
  | "file_mode_change"
  | "symlink_mode_change"
  | "rename_or_copy_unsupported"
  | "unexpected_path"
  | "duplicate_file_section";

export interface DiffHunk {
  readonly header: string;
}

export interface DiffFileSection {
  /** null only when this section creates a new file (old side is `/dev/null`). */
  readonly oldPath: string | null;
  /** null only when this section deletes a file (new side is `/dev/null`). */
  readonly newPath: string | null;
  readonly isCreation: boolean;
  readonly isDeletion: boolean;
  readonly hunks: readonly DiffHunk[];
}

export type DiffParseResult =
  | { readonly ok: true; readonly files: readonly DiffFileSection[] }
  | { readonly ok: false; readonly reason: DiffParseFailureReason; readonly detail: string };

const SYMLINK_MODE = "120000";

function fail(reason: DiffParseFailureReason, detail: string): DiffParseResult {
  return { ok: false, reason, detail };
}

/** Strips exactly one conventional leading `a/` or `b/` prefix, matching git's default `-p1` strip level. */
function stripGitPrefix(path: string): string {
  if (path.startsWith("a/") || path.startsWith("b/")) return path.slice(2);
  return path;
}

function pathSafetyIssue(path: string): "absolute_path" | "path_traversal" | null {
  if (isAbsolute(path)) return "absolute_path";
  const segments = path.split(/[/\\]/);
  if (segments.some((segment) => segment === "..")) return "path_traversal";
  return null;
}

/** Extracts the path from a `--- <path>`/`+++ <path>` line, or null for `/dev/null`. Tabs may trail (timestamp). */
function extractPathFromMarkerLine(line: string, marker: "--- " | "+++ "): string | null {
  const rest = line.slice(marker.length).split("\t")[0].trimEnd();
  if (rest === "/dev/null") return null;
  return stripGitPrefix(rest);
}

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseUnifiedDiff(diffText: string): DiffParseResult {
  if (diffText.trim().length === 0) {
    return fail("empty_diff", "Diff text is empty");
  }

  const lines = diffText.split(/\r\n|\n/);
  const files: DiffFileSection[] = [];
  const seenSectionKeys = new Set<string>();

  // Cross-check state for an optional preceding `diff --git` line; persists
  // across harmless in-between lines (index/similarity lines) until the
  // `---`/`+++` pair they describe is reached.
  let declaredOldFromGitLine: string | null | undefined;
  let declaredNewFromGitLine: string | null | undefined;

  let index = 0;
  while (index < lines.length) {
    const line = lines[index];

    if (line.length === 0) {
      index += 1;
      continue;
    }

    if (line.startsWith("diff --git ")) {
      const match = /^diff --git (\S+) (\S+)$/.exec(line);
      if (!match) return fail("malformed_header", `Malformed "diff --git" line: "${line}"`);
      declaredOldFromGitLine = match[1] === "/dev/null" ? null : stripGitPrefix(match[1]);
      declaredNewFromGitLine = match[2] === "/dev/null" ? null : stripGitPrefix(match[2]);
      index += 1;
      continue;
    }

    // Rejected immediately, not deferred: a pure rename, copy, or mode
    // change can appear with no following "---"/"+++" hunk at all, so
    // these must never rely on reaching one to be caught.
    if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      return fail("binary_patch", `Binary file diff is not supported: "${line}"`);
    }
    if (line.startsWith("GIT binary patch")) {
      return fail("binary_patch", "Git binary patch format is not supported");
    }
    if (line.startsWith("rename from ") || line.startsWith("rename to ") ||
      line.startsWith("copy from ") || line.startsWith("copy to ")) {
      return fail("rename_or_copy_unsupported", `Rename/copy operations are not supported in this stage: "${line}"`);
    }
    if (line.startsWith("old mode ")) {
      if (line.endsWith(SYMLINK_MODE)) {
        return fail("symlink_mode_change", `A symlink mode (120000) change is not supported: "${line}"`);
      }
      // Defer: the paired "new mode" line, checked next, decides whether
      // this is a symlink-mode change or an ordinary file-mode change.
      index += 1;
      continue;
    }
    if (line.startsWith("new mode ")) {
      if (line.endsWith(SYMLINK_MODE)) {
        return fail("symlink_mode_change", `A symlink mode (120000) change is not supported: "${line}"`);
      }
      return fail("file_mode_change", `A file mode change without a content change is not supported: "${line}"`);
    }
    if (line.startsWith("new file mode ") || line.startsWith("deleted file mode ")) {
      if (line.endsWith(SYMLINK_MODE)) {
        return fail("symlink_mode_change", `A symlink mode (120000) entry is not supported: "${line}"`);
      }
      index += 1;
      continue;
    }
    if (
      line.startsWith("index ") || line.startsWith("similarity index ") ||
      line.startsWith("dissimilarity index ")
    ) {
      index += 1;
      continue;
    }

    if (line.startsWith("--- ")) {
      const oldPath = extractPathFromMarkerLine(line, "--- ");
      const nextLine = lines[index + 1];
      if (nextLine === undefined || !nextLine.startsWith("+++ ")) {
        return fail("malformed_header", `"---" line is not followed by a "+++" line: "${line}"`);
      }
      const newPath = extractPathFromMarkerLine(nextLine, "+++ ");

      if (declaredOldFromGitLine !== undefined && declaredOldFromGitLine !== oldPath) {
        return fail("unexpected_path", `"diff --git" declared old path "${declaredOldFromGitLine}" but "---" says "${oldPath}"`);
      }
      if (declaredNewFromGitLine !== undefined && declaredNewFromGitLine !== newPath) {
        return fail("unexpected_path", `"diff --git" declared new path "${declaredNewFromGitLine}" but "+++" says "${newPath}"`);
      }
      declaredOldFromGitLine = undefined;
      declaredNewFromGitLine = undefined;

      if (oldPath === null && newPath === null) {
        return fail("malformed_header", 'A file section cannot have both "---" and "+++" as /dev/null');
      }
      for (const path of [oldPath, newPath]) {
        if (path === null) continue;
        const issue = pathSafetyIssue(path);
        if (issue) return fail(issue, `Unsafe path in diff header: "${path}"`);
      }

      const sectionKey = `${oldPath ?? "∅"}→${newPath ?? "∅"}`;
      if (seenSectionKeys.has(sectionKey)) {
        return fail("duplicate_file_section", `Duplicate file section: "${sectionKey}"`);
      }
      seenSectionKeys.add(sectionKey);

      // Consume this file's hunks.
      const hunks: DiffHunk[] = [];
      let cursor = index + 2;
      while (cursor < lines.length && HUNK_HEADER_PATTERN.test(lines[cursor])) {
        const hunkMatch = HUNK_HEADER_PATTERN.exec(lines[cursor])!;
        const oldCount = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
        const newCount = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
        hunks.push({ header: lines[cursor] });
        cursor += 1;

        let oldRemaining = oldCount;
        let newRemaining = newCount;
        let hasChange = false;
        while (cursor < lines.length && (oldRemaining > 0 || newRemaining > 0)) {
          const bodyLine = lines[cursor];
          if (bodyLine.startsWith("\\")) {
            cursor += 1;
            continue;
          }
          if (bodyLine.startsWith(" ")) {
            oldRemaining -= 1;
            newRemaining -= 1;
          } else if (bodyLine.startsWith("-")) {
            oldRemaining -= 1;
            hasChange = true;
          } else if (bodyLine.startsWith("+")) {
            newRemaining -= 1;
            hasChange = true;
          } else {
            return fail(
              "malformed_header",
              `Hunk body line does not start with ' ', '+', '-' or '\\': "${bodyLine}"`,
            );
          }
          cursor += 1;
        }
        if (oldRemaining !== 0 || newRemaining !== 0) {
          return fail("malformed_header", `Hunk "${hunkMatch[0]}" ended before its declared line count was satisfied`);
        }
        if (!hasChange) {
          return fail("malformed_header", `Hunk "${hunkMatch[0]}" contains no added or removed lines`);
        }
        // A "\ No newline at end of file" marker legitimately follows the
        // very last counted line of a hunk (for either side, or both) —
        // consume it here too, since the counting loop above already
        // exited once both counts hit zero and never saw this trailing
        // marker.
        while (cursor < lines.length && lines[cursor].startsWith("\\")) {
          cursor += 1;
        }
      }

      if (hunks.length === 0) {
        return fail("malformed_header", `File section "${sectionKey}" has no hunks`);
      }

      files.push({
        oldPath,
        newPath,
        isCreation: oldPath === null,
        isDeletion: newPath === null,
        hunks,
      });
      index = cursor;
      continue;
    }

    return fail("malformed_header", `Unexpected line outside any recognized diff structure: "${line}"`);
  }

  if (files.length === 0) {
    return fail("no_file_sections", "No recognizable file sections were found in the diff");
  }

  return { ok: true, files };
}
