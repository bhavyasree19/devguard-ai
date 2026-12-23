import type { SonarConfig } from "../../config/sonar-config";

/**
 * Official SonarQube Cloud Web API client for retrieving the real Compute
 * Engine task state and quality-gate result of one analysis. Deliberately
 * separate from SonarScannerService: the scanner only ever submits a
 * report and hands back a background-task id — it never knows the actual
 * quality-gate outcome itself, so that outcome is always fetched here,
 * independently, from the real API. Never fabricates a result: every
 * non-2xx response and every transport failure is classified and returned
 * as a typed failure, never silently treated as a pass.
 */

const DEFAULT_BASE_URL = "https://sonarcloud.io";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 500;
const MAX_BODY_BYTES = 200_000;

export type SonarApiFetchFn = typeof fetch;

export interface SonarQualityGateClientOptions {
  readonly config: SonarConfig;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  readonly fetchFn?: SonarApiFetchFn;
  /** Injectable for deterministic tests; defaults to the real setTimeout-based delay. */
  readonly delayFn?: (ms: number) => Promise<void>;
}

export type SonarApiFailureReason =
  | "authentication_error"
  | "network_error"
  | "missing_analysis"
  | "api_error"
  | "malformed_response";

export interface SonarApiFailure {
  readonly ok: false;
  readonly reason: SonarApiFailureReason;
  readonly detail: string;
  readonly httpStatus?: number;
}

export interface CeTaskStatus {
  readonly ok: true;
  readonly status: "PENDING" | "IN_PROGRESS" | "SUCCESS" | "FAILED" | "CANCELED";
  readonly analysisId: string | null;
  readonly errorMessage: string | null;
}
export type CeTaskResult = CeTaskStatus | SonarApiFailure;

export interface QualityGateCondition {
  readonly metricKey: string;
  readonly status: string;
  readonly comparator?: string;
  readonly errorThreshold?: string;
  readonly actualValue?: string;
}

export interface QualityGateStatusResult {
  readonly ok: true;
  readonly status: "OK" | "ERROR" | "NONE";
  readonly conditions: readonly QualityGateCondition[];
}
export type QualityGateResult = QualityGateStatusResult | SonarApiFailure;

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

/** Which failures are worth retrying — only transient/transport-shaped ones, never a deterministic rejection. */
function isRetryable(failure: SonarApiFailure): boolean {
  if (failure.reason === "network_error") return true;
  if (failure.reason === "api_error" && failure.httpStatus !== undefined && failure.httpStatus >= 500) return true;
  return false;
}

export class SonarQualityGateClient {
  private readonly config: SonarConfig;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly fetchFn: SonarApiFetchFn;
  private readonly delayFn: (ms: number) => Promise<void>;

  constructor(options: SonarQualityGateClientOptions) {
    this.config = options.config;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.fetchFn = options.fetchFn ?? fetch;
    this.delayFn = options.delayFn ?? defaultDelay;
  }

  /** GET /api/ce/task — the background-task state for one submitted analysis report. */
  async getCeTaskStatus(ceTaskId: string): Promise<CeTaskResult> {
    const result = await this.requestWithRetry(`/api/ce/task?id=${encodeURIComponent(ceTaskId)}`);
    if (!result.ok) return result;

    const task = (result.body as { task?: unknown })?.task as
      | { status?: unknown; analysisId?: unknown; errorMessage?: unknown }
      | undefined;
    const status = task?.status;
    if (typeof status !== "string" || !["PENDING", "IN_PROGRESS", "SUCCESS", "FAILED", "CANCELED"].includes(status)) {
      return { ok: false, reason: "malformed_response", detail: "ce/task response missing a recognized task.status" };
    }
    const analysisId = typeof task?.analysisId === "string" ? task.analysisId : null;
    const errorMessage = typeof task?.errorMessage === "string" ? task.errorMessage : null;
    return { ok: true, status: status as CeTaskStatus["status"], analysisId, errorMessage };
  }

  /**
   * GET /api/qualitygates/project_status — the real quality-gate result.
   * Prefer `analysisId` (exact match for one specific analysis) over
   * `projectKey` (the project's latest analysis, which could race with a
   * concurrent scan) whenever an analysisId is available.
   */
  async getProjectStatus(target: { readonly analysisId?: string } = {}): Promise<QualityGateResult> {
    const query = target.analysisId
      ? `analysisId=${encodeURIComponent(target.analysisId)}`
      : `projectKey=${encodeURIComponent(this.config.projectKey)}`;
    const result = await this.requestWithRetry(`/api/qualitygates/project_status?${query}`);
    if (!result.ok) return result;

    const projectStatus = (result.body as { projectStatus?: unknown })?.projectStatus as
      | { status?: unknown; conditions?: unknown }
      | undefined;
    const status = projectStatus?.status;
    if (typeof status !== "string" || !["OK", "ERROR", "NONE"].includes(status)) {
      return { ok: false, reason: "malformed_response", detail: "project_status response missing a recognized projectStatus.status" };
    }

    const rawConditions = Array.isArray(projectStatus?.conditions) ? projectStatus.conditions : [];
    const conditions: QualityGateCondition[] = [];
    for (const entry of rawConditions) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.metricKey !== "string" || typeof record.status !== "string") continue;
      conditions.push({
        metricKey: record.metricKey,
        status: record.status,
        comparator: typeof record.comparator === "string" ? record.comparator : undefined,
        errorThreshold: typeof record.errorThreshold === "string" ? record.errorThreshold : undefined,
        actualValue: typeof record.actualValue === "string" ? record.actualValue : undefined,
      });
    }

    return { ok: true, status: status as QualityGateStatusResult["status"], conditions };
  }

  private async requestWithRetry(path: string): Promise<{ ok: true; body: unknown } | SonarApiFailure> {
    let lastFailure: SonarApiFailure | null = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (attempt > 0) await this.delayFn(this.retryDelayMs * attempt);
      const result = await this.requestOnce(path);
      if (result.ok) return result;
      lastFailure = result;
      if (!isRetryable(result)) return result;
    }
    return lastFailure ?? { ok: false, reason: "network_error", detail: "No attempt was made" };
  }

  private async requestOnce(path: string): Promise<{ ok: true; body: unknown } | SonarApiFailure> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    // Authenticate via HTTP Basic with the token as the username and no
    // password (SonarQube's documented convention for token auth) —
    // never placed in the URL, query string, or logged anywhere.
    const authHeader = `Basic ${Buffer.from(`${this.config.token}:`).toString("base64")}`;

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: "GET",
        headers: { Authorization: authHeader, Accept: "application/json" },
        signal: controller.signal,
      });
    } catch (error) {
      return {
        ok: false,
        reason: "network_error",
        detail: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 401 || response.status === 403) {
      return { ok: false, reason: "authentication_error", detail: `HTTP ${response.status}`, httpStatus: response.status };
    }
    if (response.status === 404) {
      return { ok: false, reason: "missing_analysis", detail: `HTTP ${response.status}: no matching analysis/project`, httpStatus: 404 };
    }
    if (!response.ok) {
      const text = await this.readBodySafely(response);
      return {
        ok: false,
        reason: "api_error",
        detail: `HTTP ${response.status}: ${truncate(text, 1000)}`,
        httpStatus: response.status,
      };
    }

    const text = await this.readBodySafely(response);
    try {
      return { ok: true, body: JSON.parse(text) as unknown };
    } catch (error) {
      return {
        ok: false,
        reason: "malformed_response",
        detail: `Response body was not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private async readBodySafely(response: Response): Promise<string> {
    try {
      const text = await response.text();
      return text.length > MAX_BODY_BYTES ? text.slice(0, MAX_BODY_BYTES) : text;
    } catch (error) {
      return `<failed to read response body: ${error instanceof Error ? error.message : String(error)}>`;
    }
  }
}
