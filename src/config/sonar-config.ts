import { z } from "zod";

/**
 * Typed, Zod-validated SonarQube Cloud configuration. Reads only from an
 * explicitly supplied environment map (defaults to `process.env`) — never
 * reads a file itself, never caches a loaded value across calls. Every
 * failure path reports only field NAMES, never field VALUES: a malformed
 * or missing SONAR_TOKEN must never appear, even partially, in a thrown
 * error, a Zod issue message, or anything that could reach a log.
 */

const MAX_TOKEN_LENGTH = 512;
const MAX_KEY_LENGTH = 400;

/** Sonar project keys/organizations: letters, digits, `-`, `_`, `.`, `:` — matches SonarQube's own key constraints. */
const SONAR_KEY_PATTERN = /^[A-Za-z0-9_.:-]+$/;

export const SonarConfigSchema = z
  .object({
    token: z
      .string()
      .min(1, "SONAR_TOKEN must not be empty")
      .max(MAX_TOKEN_LENGTH, "SONAR_TOKEN is unexpectedly long")
      .refine((value) => !/\s/.test(value), "SONAR_TOKEN must not contain whitespace"),
    projectKey: z
      .string()
      .min(1, "SONAR_PROJECT_KEY must not be empty")
      .max(MAX_KEY_LENGTH, "SONAR_PROJECT_KEY is unexpectedly long")
      .regex(SONAR_KEY_PATTERN, "SONAR_PROJECT_KEY contains characters outside [A-Za-z0-9_.:-]"),
    organization: z
      .string()
      .min(1, "SONAR_ORGANIZATION must not be empty")
      .max(MAX_KEY_LENGTH, "SONAR_ORGANIZATION is unexpectedly long")
      .regex(SONAR_KEY_PATTERN, "SONAR_ORGANIZATION contains characters outside [A-Za-z0-9_.:-]"),
  })
  .strict();

export type SonarConfig = z.infer<typeof SonarConfigSchema>;

export interface SonarConfigFieldIssue {
  readonly field: "token" | "projectKey" | "organization";
  /** Never the offending value — only a human-readable description of what's wrong with it. */
  readonly message: string;
}

export interface LoadSonarConfigFailure {
  readonly ok: false;
  readonly reason: "missing_fields" | "invalid_fields";
  readonly issues: readonly SonarConfigFieldIssue[];
}
export interface LoadSonarConfigSuccess {
  readonly ok: true;
  readonly config: SonarConfig;
}
export type LoadSonarConfigResult = LoadSonarConfigSuccess | LoadSonarConfigFailure;

const ENV_FIELD_NAMES = {
  token: "SONAR_TOKEN",
  projectKey: "SONAR_PROJECT_KEY",
  organization: "SONAR_ORGANIZATION",
} as const;

/**
 * Loads and validates SonarQube Cloud configuration from `env` (defaults to
 * `process.env`). Never throws: every failure is reported as a typed
 * result whose issues reference only field names, never values.
 */
export function loadSonarConfig(env: NodeJS.ProcessEnv = process.env): LoadSonarConfigResult {
  const raw = {
    token: env.SONAR_TOKEN,
    projectKey: env.SONAR_PROJECT_KEY,
    organization: env.SONAR_ORGANIZATION,
  };

  const missing = (Object.keys(raw) as (keyof typeof raw)[]).filter(
    (field) => raw[field] === undefined || raw[field] === "",
  );
  if (missing.length > 0) {
    return {
      ok: false,
      reason: "missing_fields",
      issues: missing.map((field) => ({
        field,
        message: `${ENV_FIELD_NAMES[field]} is not set`,
      })),
    };
  }

  const result = SonarConfigSchema.safeParse(raw);
  if (!result.success) {
    return {
      ok: false,
      reason: "invalid_fields",
      issues: result.error.issues.map((issue) => ({
        field: issue.path[0] as SonarConfigFieldIssue["field"],
        message: issue.message,
      })),
    };
  }

  return { ok: true, config: result.data };
}

/** Human-readable summary of a load failure, safe to log — never includes a value. */
export function describeSonarConfigFailure(failure: LoadSonarConfigFailure): string {
  return failure.issues.map((issue) => `${ENV_FIELD_NAMES[issue.field]}: ${issue.message}`).join("; ");
}
