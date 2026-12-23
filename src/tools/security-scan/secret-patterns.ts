/**
 * Shared, deterministic secret-detection patterns and redaction helper.
 * Used both by the static security analyzer (to find literal hardcoded
 * secrets) and defensively by the security-analyst backend (to redact any
 * secret-shaped substring before it could ever appear in a finding, a
 * log, or a persisted record — regardless of whether the match came from
 * our own detector or a model-proposed finding).
 */

export interface SecretPatternMatch {
  readonly patternId: string;
  readonly matchedText: string;
}

interface NamedPattern {
  readonly id: string;
  readonly pattern: RegExp;
}

const SECRET_PATTERNS: readonly NamedPattern[] = [
  { id: "aws-access-key-id", pattern: /AKIA[0-9A-Z]{16}/g },
  { id: "generic-api-key-assignment", pattern: /(?:api[_-]?key|apikey)\s*[:=]\s*["'][A-Za-z0-9_\-]{16,}["']/gi },
  { id: "generic-secret-assignment", pattern: /(?:secret|password|passwd|pwd)\s*[:=]\s*["'][^"'\s]{8,}["']/gi },
  { id: "generic-token-assignment", pattern: /(?:token|access[_-]?token|auth[_-]?token)\s*[:=]\s*["'][A-Za-z0-9_\-.]{16,}["']/gi },
  { id: "private-key-block", pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g },
  { id: "slack-token", pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { id: "bearer-token-header", pattern: /Bearer\s+[A-Za-z0-9_\-.]{20,}/g },
];

const REDACTED_PLACEHOLDER = "***REDACTED***";

/** Finds every secret-shaped substring in `text`, without ever logging or returning the match's surrounding content beyond what the caller already has. */
export function findSecretPatternMatches(text: string): SecretPatternMatch[] {
  const matches: SecretPatternMatch[] = [];
  for (const { id, pattern } of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      matches.push({ patternId: id, matchedText: match[0] });
      if (match[0].length === 0) pattern.lastIndex += 1; // guard against zero-width matches looping forever
    }
  }
  return matches;
}

/** Redacts every secret-shaped substring found in `text`. Idempotent: redacting already-redacted text is a no-op. */
export function redactSecretPatterns(text: string): string {
  let result = text;
  for (const match of findSecretPatternMatches(text)) {
    result = result.split(match.matchedText).join(REDACTED_PLACEHOLDER);
  }
  return result;
}

export function containsSecretPattern(text: string): boolean {
  return findSecretPatternMatches(text).length > 0;
}
