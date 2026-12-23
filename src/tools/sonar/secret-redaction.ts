/**
 * Defense-in-depth secret redaction for anything captured from the Sonar
 * scanner subprocess or its own log output. The scanner itself already
 * redacts known secret properties (verified in `@sonar/scan`'s own
 * `secrets.js`), but this project never relies on an external tool's
 * redaction alone: every token this module is told about is stripped from
 * captured text before that text is stored, returned, or could reach a log.
 */

const REDACTED_PLACEHOLDER = "***REDACTED***";

/** Replaces every literal occurrence of `secret` in `text` with a fixed placeholder. */
export function redactSecret(text: string, secret: string): string {
  if (secret.length === 0) return text;
  return text.split(secret).join(REDACTED_PLACEHOLDER);
}

/** Applies `redactSecret` for every secret in `secrets`, in order. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  return secrets.reduce((acc, secret) => redactSecret(acc, secret), text);
}
