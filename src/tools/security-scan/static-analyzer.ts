import { readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { tryRealpath } from "../../orchestration/execution/worktree-safety";
import { findSecretPatternMatches, redactSecretPatterns } from "./secret-patterns";

/**
 * Deterministic, read-only, regex-based static analyzer. No code is ever
 * executed, required, or imported — every candidate finding below is a
 * literal pattern match against real file text, with a real line number
 * and a real (redacted-if-secret) snippet. This is the ONLY source of
 * "confirmed" findings in the Security & Red-Team agent; anything beyond
 * these patterns is, at best, a model "suspected" hypothesis layered on
 * top (see security-analyst-backend.ts).
 */

export type SecurityPatternCategory =
  | "Secrets" | "Injection" | "Configuration" | "Authentication" | "InputValidation";

interface NamedCheck {
  readonly patternId: string;
  readonly category: SecurityPatternCategory;
  readonly pattern: RegExp;
  readonly explanationTemplate: string;
}

const STATIC_CHECKS: readonly NamedCheck[] = [
  {
    patternId: "hardcoded-secret",
    category: "Secrets",
    // handled specially via findSecretPatternMatches below, not a plain regex test
    pattern: /$^/,
    explanationTemplate: "A hardcoded secret-shaped literal was found directly in source code.",
  },
  {
    patternId: "eval-usage",
    category: "Injection",
    pattern: /\beval\s*\(/g,
    explanationTemplate: "Use of eval() can execute arbitrary code if any part of its argument is influenced by untrusted input.",
  },
  {
    patternId: "function-constructor",
    category: "Injection",
    pattern: /new\s+Function\s*\(/g,
    explanationTemplate: "The Function constructor compiles a string into executable code, similar in risk to eval().",
  },
  {
    patternId: "child-process-string-concat",
    category: "Injection",
    pattern: /\bexec(?:Sync)?\s*\(/g,
    explanationTemplate: "child_process.exec()/execSync() built from string concatenation or interpolation can allow shell command injection if any interpolated value is attacker-influenced.",
  },
  {
    patternId: "sql-string-concat",
    category: "Injection",
    pattern: /\b(?:SELECT|INSERT|UPDATE|DELETE)\b/gi,
    explanationTemplate: "A SQL-like statement appears to be built via string concatenation or interpolation, which can allow SQL injection if any interpolated value is attacker-influenced.",
  },
  {
    patternId: "tls-verification-disabled",
    category: "Configuration",
    pattern: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0/g,
    explanationTemplate: "TLS certificate verification has been explicitly disabled, allowing man-in-the-middle attacks.",
  },
  {
    patternId: "wildcard-cors",
    category: "Configuration",
    pattern: /Access-Control-Allow-Origin['"]?\s*[:,]\s*['"]\*['"]/g,
    explanationTemplate: "A wildcard CORS policy (Access-Control-Allow-Origin: *) allows any origin to make credentialed-adjacent requests.",
  },
  {
    patternId: "weak-hash-algorithm",
    category: "Authentication",
    pattern: /createHash\s*\(\s*['"](?:md5|sha1)['"]\s*\)/gi,
    explanationTemplate: "MD5/SHA-1 are not suitable for password hashing or integrity against a motivated attacker.",
  },
];

export interface SecurityCandidateFinding {
  readonly patternId: string;
  readonly category: SecurityPatternCategory;
  readonly affectedFile: string;
  readonly lineNumber: number;
  /** Already redacted if it overlapped a detected secret — safe to hand to a model or persist. */
  readonly evidenceSnippet: string;
  readonly explanation: string;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function lineTextAt(text: string, lineNumber: number): string {
  const lines = text.split(/\r\n|\n/);
  return lines[lineNumber - 1] ?? "";
}

/** Scans one file's already-read text content for every static check; returns findings with real line numbers and redacted, verbatim-from-the-real-line snippets. */
export function scanTextForSecurityCandidates(affectedFile: string, text: string): SecurityCandidateFinding[] {
  const findings: SecurityCandidateFinding[] = [];

  for (const secretMatch of findSecretPatternMatches(text)) {
    const index = text.indexOf(secretMatch.matchedText);
    const lineNumber = index === -1 ? 1 : lineNumberAt(text, index);
    const rawLine = lineTextAt(text, lineNumber).trim().slice(0, 300);
    findings.push({
      patternId: "hardcoded-secret",
      category: "Secrets",
      affectedFile,
      lineNumber,
      evidenceSnippet: redactSecretPatterns(rawLine),
      explanation: "A hardcoded secret-shaped literal was found directly in source code.",
    });
  }

  for (const check of STATIC_CHECKS) {
    if (check.patternId === "hardcoded-secret") continue; // handled above
    check.pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = check.pattern.exec(text)) !== null) {
      const lineNumber = lineNumberAt(text, match.index);
      const rawLine = lineTextAt(text, lineNumber).trim().slice(0, 300);
      if (check.patternId === "child-process-string-concat" &&
        !rawLine.includes("${") && !rawLine.includes("+")) continue;
      if (check.patternId === "sql-string-concat" &&
        !rawLine.includes("${") && !rawLine.includes("+")) continue;
      findings.push({
        patternId: check.patternId,
        category: check.category,
        affectedFile,
        lineNumber,
        evidenceSnippet: redactSecretPatterns(rawLine),
        explanation: check.explanationTemplate,
      });
      if (match[0].length === 0) check.pattern.lastIndex += 1;
    }
  }

  return findings;
}

const MAX_FILE_BYTES_TO_SCAN = 1024 * 1024;

export class SecurityScanRootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecurityScanRootError";
  }
}

export interface ScannedFileContent {
  readonly path: string;
  readonly content: string;
}

/**
 * Reads `relativeFilePaths` safely within `repositoryRoot` (traversal/
 * symlink-escape protected, size-bounded) and returns their real text
 * content, plus every file that could not be read honestly reported as
 * skipped rather than silently dropped.
 */
export function readScannedFiles(
  repositoryRoot: string,
  relativeFilePaths: readonly string[],
): { readonly files: readonly ScannedFileContent[]; readonly skipped: readonly { readonly path: string; readonly reason: string }[] } {
  const normalizedRoot = resolve(repositoryRoot);
  const realRoot = tryRealpath(normalizedRoot);
  if (!realRoot) {
    throw new SecurityScanRootError(`Repository root does not exist or could not be resolved: "${repositoryRoot}"`);
  }

  const files: ScannedFileContent[] = [];
  const skipped: { path: string; reason: string }[] = [];

  for (const relativePath of relativeFilePaths) {
    if (relativePath.includes("..") || relativePath.startsWith("/") || relativePath.startsWith("\\")) {
      skipped.push({ path: relativePath, reason: "path_traversal_rejected" });
      continue;
    }
    const candidate = resolve(realRoot, relativePath);
    let stats;
    try {
      stats = statSync(candidate);
    } catch {
      skipped.push({ path: relativePath, reason: "not_found" });
      continue;
    }
    const realCandidate = tryRealpath(candidate);
    if (!realCandidate || !(realCandidate === realRoot || realCandidate.startsWith(realRoot + sep))) {
      skipped.push({ path: relativePath, reason: "outside_repository_root" });
      continue;
    }
    if (!stats.isFile()) {
      skipped.push({ path: relativePath, reason: "not_a_file" });
      continue;
    }
    if (stats.size > MAX_FILE_BYTES_TO_SCAN) {
      skipped.push({ path: relativePath, reason: "oversized" });
      continue;
    }
    try {
      files.push({ path: relativePath, content: readFileSync(realCandidate, "utf8") });
    } catch (error) {
      skipped.push({ path: relativePath, reason: `read_error: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  return { files, skipped };
}
