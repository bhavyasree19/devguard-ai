import { realpathSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { CodeReviewOutput } from "../contracts/stage-4-10";

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const FILE_LINE_REF_PATTERN = /^([^:\s][^:]*):(\d+)$/;
const MAX_VERIFIED_FILE_BYTES = 512 * 1024;
const MIN_MEANINGFUL_SNIPPET_LENGTH = 3;

export interface ParsedDiffFileEvidence {
  readonly path: string;
  readonly oldLines: ReadonlyMap<number, string>;
  readonly newLines: ReadonlyMap<number, string>;
  readonly hunkHeaders: readonly string[];
  readonly rawDiffLines: readonly string[];
  readonly addedOrContextText: string;
  readonly removedText: string;
}

export interface GroundingSourceBundle {
  readonly commitOrDiffReference: string;
  readonly rawDiff: string;
  readonly changedFiles: readonly string[];
  readonly files: ReadonlyMap<string, ParsedDiffFileEvidence>;
  readonly requirements: readonly string[];
  readonly testResults: readonly string[];
  readonly repositoryFiles: ReadonlyMap<string, readonly string[]>;
}

export type CodeReviewGroundingFailureCode =
  | "UNGROUNDED_REVIEW_EVIDENCE"
  | "HALLUCINATED_FILE_REFERENCE"
  | "INVALID_LINE_REFERENCE"
  | "INVALID_FINDING_CLASSIFICATION";

export interface CodeReviewGroundingFailure {
  readonly ok: false;
  readonly code: CodeReviewGroundingFailureCode;
  readonly message: string;
  readonly rejectedReferences: readonly string[];
}

export interface CodeReviewGroundingSuccess {
  readonly ok: true;
  readonly output: CodeReviewOutput;
}

export type CodeReviewGroundingResult =
  | CodeReviewGroundingSuccess
  | CodeReviewGroundingFailure;

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").trim();
}

function stripGitPrefix(path: string): string {
  const normalized = normalizePath(path);
  if (normalized.startsWith("a/") || normalized.startsWith("b/")) {
    return normalized.slice(2);
  }
  return normalized;
}

function parseMarkerPath(line: string, marker: "--- " | "+++ "): string | null {
  const rest = line.slice(marker.length).split("\t")[0]?.trimEnd() ?? "";
  if (rest === "/dev/null") return null;
  return stripGitPrefix(rest);
}

/**
 * Extracts per-file hunk line maps and verbatim diff lines from a unified diff.
 * Pure text parsing — never invokes git or reads files.
 */
export function parseDiffEvidence(rawDiff: string): Map<string, ParsedDiffFileEvidence> {
  const lines = rawDiff.split(/\r\n|\n/);
  const result = new Map<string, ParsedDiffFileEvidence>();

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.startsWith("--- ")) {
      index += 1;
      continue;
    }
    const nextLine = lines[index + 1] ?? "";
    if (!nextLine.startsWith("+++ ")) {
      index += 1;
      continue;
    }
    const newPath = parseMarkerPath(nextLine, "+++ ");
    const oldPath = parseMarkerPath(line, "--- ");
    const canonicalPath = newPath ?? oldPath;
    index += 2;

    if (!canonicalPath) continue;

    const oldLines = new Map<number, string>();
    const newLines = new Map<number, string>();
    const hunkHeaders: string[] = [];
    const rawDiffLines: string[] = [];
    const addedOrContextLines: string[] = [];
    const removedLines: string[] = [];

    while (index < lines.length) {
      const current = lines[index] ?? "";
      if (current.startsWith("diff --git ") || current.startsWith("--- ")) break;
      const hunkMatch = HUNK_HEADER_PATTERN.exec(current);
      if (!hunkMatch) {
        index += 1;
        continue;
      }
      hunkHeaders.push(current);
      rawDiffLines.push(current);
      let oldLineNo = Number(hunkMatch[1]);
      let newLineNo = Number(hunkMatch[3]);
      let oldRemaining = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      let newRemaining = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      index += 1;

      while (index < lines.length && (oldRemaining > 0 || newRemaining > 0)) {
        const body = lines[index] ?? "";
        if (body.startsWith("\\")) {
          rawDiffLines.push(body);
          index += 1;
          continue;
        }
        if (body.startsWith(" ")) {
          const text = body.slice(1);
          oldLines.set(oldLineNo, text);
          newLines.set(newLineNo, text);
          addedOrContextLines.push(text);
          rawDiffLines.push(body);
          oldLineNo += 1;
          newLineNo += 1;
          oldRemaining -= 1;
          newRemaining -= 1;
        } else if (body.startsWith("-")) {
          const text = body.slice(1);
          oldLines.set(oldLineNo, text);
          removedLines.push(text);
          rawDiffLines.push(body);
          oldLineNo += 1;
          oldRemaining -= 1;
        } else if (body.startsWith("+")) {
          const text = body.slice(1);
          newLines.set(newLineNo, text);
          addedOrContextLines.push(text);
          rawDiffLines.push(body);
          newLineNo += 1;
          newRemaining -= 1;
        } else {
          break;
        }
        index += 1;
      }
    }

    result.set(canonicalPath, {
      path: canonicalPath,
      oldLines,
      newLines,
      hunkHeaders,
      rawDiffLines,
      addedOrContextText: addedOrContextLines.join("\n"),
      removedText: removedLines.join("\n"),
    });
  }

  return result;
}

function readSafeChangedFileLines(repositoryRoot: string, relativeFile: string): string[] | null {
  const normalized = normalizePath(relativeFile);
  if (!normalized || isAbsolute(normalized) || normalized.split("/").includes("..")) {
    return null;
  }
  try {
    const rootReal = realpathSync(resolve(repositoryRoot));
    const candidate = resolve(rootReal, normalized);
    const candidateReal = realpathSync(candidate);
    const rel = relative(rootReal, candidateReal);
    if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`) || isAbsolute(rel)) {
      return null;
    }
    const stat = statSync(candidateReal);
    if (!stat.isFile() || stat.size > MAX_VERIFIED_FILE_BYTES) {
      return null;
    }
    return readFileSync(candidateReal, "utf8").split(/\r\n|\n/);
  } catch {
    return null;
  }
}

export function buildGroundingSources(options: {
  readonly repositoryRoot: string;
  readonly commitOrDiffReference: string;
  readonly diff: string;
  readonly requirements: readonly string[];
  readonly testResults?: readonly string[];
  readonly readRepositoryFiles?: boolean;
}): GroundingSourceBundle {
  const files = parseDiffEvidence(options.diff);
  const changedFiles = [...options.diff.matchAll(/^\+\+\+\s+b\/(.+)$/gm)].map((match) =>
    normalizePath(match[1].split("\t")[0] ?? ""));
  const repositoryFiles = new Map<string, readonly string[]>();
  if (options.readRepositoryFiles !== false) {
    for (const file of changedFiles) {
      const lines = readSafeChangedFileLines(options.repositoryRoot, file);
      if (lines) repositoryFiles.set(file, lines);
    }
  }
  return {
    commitOrDiffReference: options.commitOrDiffReference.trim(),
    rawDiff: options.diff,
    changedFiles,
    files,
    requirements: options.requirements.map((entry) => entry.trim()).filter(Boolean),
    testResults: (options.testResults ?? []).map((entry) => entry.trim()).filter(Boolean),
    repositoryFiles,
  };
}

function isMeaningfulReference(reference: string): boolean {
  const trimmed = reference.trim();
  if (trimmed.length < MIN_MEANINGFUL_SNIPPET_LENGTH) return false;
  return /[A-Za-z0-9_]/.test(trimmed);
}

/** True when the reference is one or more COMPLETE raw diff lines (prefix included), at line boundaries. */
function isWholeDiffLineBlock(reference: string, rawDiff: string): boolean {
  let from = 0;
  for (;;) {
    const index = rawDiff.indexOf(reference, from);
    if (index < 0) return false;
    const end = index + reference.length;
    const startsLine = index === 0 || rawDiff[index - 1] === "\n";
    const endsLine = end === rawDiff.length || rawDiff[end] === "\n" || rawDiff[end] === "\r";
    if (startsLine && endsLine) return true;
    from = index + 1;
  }
}

/**
 * Diff-line references are accepted only as complete diff lines (a removed line keeps its "-" prefix,
 * so it can never pass as current code) or as text from the new side (added/context lines).
 * Bare text that exists only on the removed side is stale and is not accepted.
 */
function matchesRawDiffLineOrBlock(reference: string, sources: GroundingSourceBundle): boolean {
  if (isWholeDiffLineBlock(reference, sources.rawDiff)) return true;
  for (const file of sources.files.values()) {
    if (file.addedOrContextText.includes(reference)) return true;
  }
  return false;
}

function matchesFileLineReference(reference: string, sources: GroundingSourceBundle): boolean {
  const match = FILE_LINE_REF_PATTERN.exec(reference.trim());
  if (!match) return false;
  const path = normalizePath(match[1] ?? "");
  const lineNumber = Number(match[2]);
  if (!Number.isInteger(lineNumber) || lineNumber <= 0) return false;
  if (!sources.changedFiles.includes(path)) return false;
  // A bare file:line reference means the CURRENT file. Old-side (removed) line numbers are stale.
  const repoLines = sources.repositoryFiles.get(path);
  if (repoLines !== undefined) return lineNumber <= repoLines.length;
  return sources.files.get(path)?.newLines.has(lineNumber) === true;
}

function matchesSingleSourceList(reference: string, entries: readonly string[]): boolean {
  return entries.some((entry) => entry.includes(reference));
}

function matchesRepositoryFile(
  reference: string,
  sources: GroundingSourceBundle,
  targetFile?: string,
): boolean {
  if (targetFile !== undefined) {
    const lines = sources.repositoryFiles.get(normalizePath(targetFile));
    return lines !== undefined && lines.join("\n").includes(reference);
  }
  for (const lines of sources.repositoryFiles.values()) {
    if (lines.join("\n").includes(reference)) return true;
  }
  return false;
}

/** Lines of the declared source version starting at `lineNumber`, or null when that line does not exist there. */
function linesFromDeclaredSource(
  normalizedFile: string,
  lineNumber: number,
  count: number,
  sources: GroundingSourceBundle,
  sourceKind: "git_diff" | "requirement" | "repository_file" | "test_result" | undefined,
  diffSide: "new" | "old" | undefined,
): string[] | null {
  let lineAt: (n: number) => string | undefined;
  if (sourceKind === "git_diff") {
    const evidence = sources.files.get(normalizedFile);
    if (!evidence) return null;
    const map = diffSide === "old" ? evidence.oldLines : evidence.newLines;
    lineAt = (n) => map.get(n);
  } else {
    const repoLines = sources.repositoryFiles.get(normalizedFile);
    if (repoLines !== undefined) {
      lineAt = (n) => repoLines[n - 1];
    } else {
      const evidence = sources.files.get(normalizedFile);
      if (!evidence) return null;
      lineAt = (n) => evidence.newLines.get(n);
    }
  }
  if (lineAt(lineNumber) === undefined) return null;
  const out: string[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    const text = lineAt(lineNumber + offset);
    if (text === undefined) break;
    out.push(text);
  }
  return out;
}

/**
 * A line number is valid only for the declared source version: git_diff + "old" uses the removed side,
 * git_diff otherwise uses the new side, and repository_file uses the current file. Old and new line
 * numbers are never interchangeable. When a snippet is given, it must start on that line.
 */
export function isLineNumberValidForFile(
  filePath: string,
  lineNumber: number,
  sources: GroundingSourceBundle,
  sourceKind?: "git_diff" | "requirement" | "repository_file" | "test_result",
  diffSide?: "new" | "old",
  snippet?: string,
): boolean {
  if (!Number.isInteger(lineNumber) || lineNumber <= 0) return false;
  const count = snippet === undefined ? 1 : snippet.split("\n").length;
  const lines = linesFromDeclaredSource(normalizePath(filePath), lineNumber, count, sources, sourceKind, diffSide);
  if (lines === null) return false;
  return snippet === undefined || lines.join("\n").includes(snippet);
}

export function isEvidenceReferenceGrounded(
  reference: string,
  sources: GroundingSourceBundle,
): boolean {
  const trimmed = reference.trim();
  if (!isMeaningfulReference(trimmed)) return false;

  if (sources.rawDiff.trim().length > 0 && trimmed === sources.commitOrDiffReference) {
    return true;
  }
  if (sources.changedFiles.includes(normalizePath(trimmed))) {
    return true;
  }
  if (matchesFileLineReference(trimmed, sources)) {
    return true;
  }
  if (matchesRawDiffLineOrBlock(trimmed, sources)) {
    return true;
  }
  if (matchesSingleSourceList(trimmed, sources.requirements)) {
    return true;
  }
  if (matchesSingleSourceList(trimmed, sources.testResults)) {
    return true;
  }
  if (matchesRepositoryFile(trimmed, sources)) {
    return true;
  }
  return false;
}

function isFindingSnippetGrounded(
  snippet: string,
  evidenceSource: "git_diff" | "requirement" | "repository_file" | "test_result",
  affectedFile: string,
  sources: GroundingSourceBundle,
  diffSide: "new" | "old" | undefined,
): boolean {
  // The quotation is matched exactly as the model produced it: no trimming or normalization.
  if (!isMeaningfulReference(snippet)) return false;
  const normalizedFile = normalizePath(affectedFile);

  switch (evidenceSource) {
    case "git_diff": {
      const fileEvidence = sources.files.get(normalizedFile);
      if (!fileEvidence) return false;
      return diffSide === "old"
        ? fileEvidence.removedText.includes(snippet)
        : fileEvidence.addedOrContextText.includes(snippet);
    }
    case "requirement":
      return matchesSingleSourceList(snippet, sources.requirements);
    case "repository_file":
      return matchesRepositoryFile(snippet, sources, normalizedFile);
    case "test_result":
      return matchesSingleSourceList(snippet, sources.testResults);
  }
}

/**
 * Detects mixed source versions: every new-side line in the supplied diff must equal the same line of the
 * current repository file. A mismatch means the diff and the file come from different states.
 */
export function findStaleDiffLines(sources: GroundingSourceBundle): string[] {
  const stale: string[] = [];
  for (const [path, evidence] of sources.files) {
    const current = sources.repositoryFiles.get(path);
    if (current === undefined) continue;
    for (const [lineNumber, text] of evidence.newLines) {
      if (current[lineNumber - 1] !== text) stale.push(`${path}:${lineNumber}`);
    }
  }
  return stale;
}

/**
 * 1-based line numbers, in the declared source version, on which the snippet starts.
 * git_diff uses the declared diff side's own numbering; repository_file uses the current file.
 */
function snippetStartLines(
  snippet: string,
  evidenceSource: "git_diff" | "requirement" | "repository_file" | "test_result",
  affectedFile: string,
  sources: GroundingSourceBundle,
  diffSide: "new" | "old" | undefined,
): number[] {
  let lineAt: (n: number) => string | undefined;
  let candidates: number[];
  if (evidenceSource === "repository_file") {
    const lines = sources.repositoryFiles.get(normalizePath(affectedFile));
    if (!lines) return [];
    lineAt = (n) => lines[n - 1];
    candidates = lines.map((_, index) => index + 1);
  } else if (evidenceSource === "git_diff") {
    const evidence = sources.files.get(normalizePath(affectedFile));
    if (!evidence) return [];
    const map = diffSide === "old" ? evidence.oldLines : evidence.newLines;
    lineAt = (n) => map.get(n);
    candidates = [...map.keys()].sort((a, b) => a - b);
  } else {
    return [];
  }
  const count = snippet.split("\n").length;
  const starts: number[] = [];
  for (const start of candidates) {
    const window: string[] = [];
    for (let offset = 0; offset < count; offset += 1) {
      const text = lineAt(start + offset);
      if (text === undefined) break;
      window.push(text);
    }
    const joined = window.join("\n");
    const at = joined.indexOf(snippet);
    if (at >= 0 && at <= (window[0]?.length ?? 0)) starts.push(start);
  }
  return starts;
}

/**
 * The line number stored for a finding is derived from its verified snippet, never taken on trust from
 * the model. A unique location is used as is. If the snippet occurs more than once, the model's own
 * number is kept only when it is one of the real locations; otherwise, or when no location can be
 * determined (requirement and test_result evidence), the line number is null.
 */
export function deriveVerifiedLineNumber(
  finding: CodeReviewOutput["findings"][number],
  sources: GroundingSourceBundle,
): number | null {
  const starts = snippetStartLines(
    finding.evidenceSnippet, finding.evidenceSource, finding.affectedFile, sources, finding.diffSide,
  );
  if (starts.length === 1) return starts[0] ?? null;
  if (starts.length > 1 && finding.lineNumber !== null && starts.includes(finding.lineNumber)) return finding.lineNumber;
  return null;
}

export function describeValidDiffRanges(sources: GroundingSourceBundle): string {
  const lines: string[] = [];
  for (const file of sources.changedFiles) {
    const evidence = sources.files.get(file);
    if (!evidence || evidence.newLines.size === 0) {
      lines.push(`- ${file}: (no new-side hunk lines)`);
      continue;
    }
    const sorted = [...evidence.newLines.keys()].sort((a, b) => a - b);
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    lines.push(`- ${file}: lines ${first}-${last}`);
  }
  return lines.join("\n");
}

/**
 * Validates every review finding, line number, classification, and top-level
 * evidence reference against the real source bundle. Never weakens checks.
 */
export function validateCodeReviewGrounding(
  parsed: CodeReviewOutput,
  sources: GroundingSourceBundle,
): CodeReviewGroundingResult {
  const knownFiles = new Set(sources.changedFiles);

  const hallucinatedFiles = parsed.findings
    .map((finding) => normalizePath(finding.affectedFile))
    .filter((file) => !knownFiles.has(file));
  if (hallucinatedFiles.length > 0) {
    const unique = [...new Set(hallucinatedFiles)];
    return {
      ok: false,
      code: "HALLUCINATED_FILE_REFERENCE",
      message: `A review finding referenced ${unique.length} unchanged or unknown file(s): ${JSON.stringify(unique)}`,
      rejectedReferences: unique,
    };
  }

  for (const finding of parsed.findings) {
    if (finding.kind === "suggestion" && finding.confirmationStatus === "confirmed") {
      return {
        ok: false,
        code: "INVALID_FINDING_CLASSIFICATION",
        message: `Finding "${finding.findingId}" is a suggestion and must not be marked as confirmed`,
        rejectedReferences: [`${finding.findingId}:kind=suggestion,confirmationStatus=confirmed`],
      };
    }
    if (finding.kind === "verified_finding" && finding.confirmationStatus === "suggestion") {
      return {
        ok: false,
        code: "INVALID_FINDING_CLASSIFICATION",
        message: `Finding "${finding.findingId}" is a verified_finding and must not be marked with confirmationStatus=suggestion`,
        rejectedReferences: [`${finding.findingId}:kind=verified_finding,confirmationStatus=suggestion`],
      };
    }

    // A model-supplied line number is never trusted and never decides validity: after the snippet is
    // verified, the stored line number is derived deterministically from that snippet (see below).

    if (!isFindingSnippetGrounded(finding.evidenceSnippet, finding.evidenceSource, finding.affectedFile, sources, finding.diffSide)) {
      const ref = `${finding.findingId} (${finding.evidenceSource}): ${finding.evidenceSnippet}`;
      return {
        ok: false,
        code: "UNGROUNDED_REVIEW_EVIDENCE",
        message: `Finding "${finding.findingId}" cited evidenceSnippet not found in ${finding.evidenceSource}${finding.evidenceSource === "git_diff" ? ` (${finding.diffSide === "old" ? "old/removed" : "new/current"} side)` : ""}: ${JSON.stringify(finding.evidenceSnippet)}`,
        rejectedReferences: [ref],
      };
    }
  }

  const ungroundedReferences = parsed.evidenceReferences.filter(
    (reference) => !isEvidenceReferenceGrounded(reference, sources),
  );
  if (ungroundedReferences.length > 0) {
    return {
      ok: false,
      code: "UNGROUNDED_REVIEW_EVIDENCE",
      message: `Review cited ${ungroundedReferences.length} reference(s) not present in allowed evidence sources: ${JSON.stringify(ungroundedReferences)}`,
      rejectedReferences: ungroundedReferences,
    };
  }

  // Normalize confirmed status only for verified findings that passed every grounding check.
  const normalizedFindings = parsed.findings.map((finding) => ({
    ...finding,
    affectedFile: normalizePath(finding.affectedFile),
    lineNumber: deriveVerifiedLineNumber(finding, sources),
    confirmationStatus: finding.kind === "suggestion" ? "suggestion" as const : "confirmed" as const,
  }));

  const unresolvedConfirmedCritical = parsed.unresolvedDisagreements.length > 0 &&
    normalizedFindings.some((finding) =>
      finding.kind === "verified_finding" &&
      finding.confirmationStatus === "confirmed" &&
      (finding.severity === "Critical" || finding.severity === "High"));

  return {
    ok: true,
    output: {
      ...parsed,
      changedFiles: [...sources.changedFiles],
      findings: normalizedFindings,
      verdict: unresolvedConfirmedCritical ? "NEEDS_HUMAN_REVIEW" : parsed.verdict,
    },
  };
}

