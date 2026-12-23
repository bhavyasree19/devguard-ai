import { describe, expect, it, vi } from "vitest";
import { SonarQualityGateClient, type SonarApiFetchFn } from "../../../../src/tools/sonar/sonar-quality-gate-client";
import type { SonarConfig } from "../../../../src/config/sonar-config";

const CONFIG: SonarConfig = { token: "s3cr3t-token-value", projectKey: "my-project", organization: "my-org" };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function textResponse(status: number, body: string): Response {
  return new Response(body, { status });
}

function noDelay(): Promise<void> {
  return Promise.resolve();
}

describe("SonarQualityGateClient", () => {
  describe("getCeTaskStatus", () => {
    it("returns a successful CE task status with analysisId", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(
        jsonResponse(200, { task: { id: "ce-1", status: "SUCCESS", analysisId: "analysis-123" } }),
      );
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay });

      const result = await client.getCeTaskStatus("ce-1");

      expect(result).toEqual({ ok: true, status: "SUCCESS", analysisId: "analysis-123", errorMessage: null });
    });

    it("returns a FAILED CE task status with its error message", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(
        jsonResponse(200, { task: { id: "ce-1", status: "FAILED", errorMessage: "Project settings could not be loaded" } }),
      );
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay });

      const result = await client.getCeTaskStatus("ce-1");

      expect(result).toEqual({ ok: true, status: "FAILED", analysisId: null, errorMessage: "Project settings could not be loaded" });
    });

    it("reports malformed_response for an unrecognized status", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(jsonResponse(200, { task: { status: "WEIRD" } }));
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay });

      const result = await client.getCeTaskStatus("ce-1");

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("malformed_response");
    });
  });

  describe("getProjectStatus", () => {
    it("returns a passing quality gate with conditions", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(
        jsonResponse(200, {
          projectStatus: {
            status: "OK",
            conditions: [{ status: "OK", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "95" }],
          },
        }),
      );
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay });

      const result = await client.getProjectStatus({ analysisId: "analysis-123" });

      expect(result).toEqual({
        ok: true,
        status: "OK",
        conditions: [{ metricKey: "new_coverage", status: "OK", comparator: "LT", errorThreshold: "80", actualValue: "95" }],
      });
    });

    it("returns a failed quality gate (ERROR) with its failing conditions", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(
        jsonResponse(200, {
          projectStatus: {
            status: "ERROR",
            conditions: [{ status: "ERROR", metricKey: "new_bugs", comparator: "GT", errorThreshold: "0", actualValue: "3" }],
          },
        }),
      );
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay });

      const result = await client.getProjectStatus({ analysisId: "analysis-123" });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("unreachable");
      expect(result.status).toBe("ERROR");
      expect(result.conditions[0].metricKey).toBe("new_bugs");
    });

    it("returns NONE as a real, legitimate status (not a failure)", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(
        jsonResponse(200, { projectStatus: { status: "NONE", conditions: [] } }),
      );
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay });

      const result = await client.getProjectStatus({ analysisId: "analysis-123" });

      expect(result).toEqual({ ok: true, status: "NONE", conditions: [] });
    });

    it("falls back to projectKey when no analysisId is given", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(
        jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } }),
      );
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay });

      await client.getProjectStatus();

      const calledUrl = fetchFn.mock.calls[0][0] as string;
      expect(calledUrl).toContain(`projectKey=${CONFIG.projectKey}`);
    });

    it("classifies HTTP 401 as authentication_error without retrying", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(textResponse(401, "Unauthorized"));
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay, maxRetries: 3 });

      const result = await client.getProjectStatus({ analysisId: "a" });

      expect(result).toEqual({ ok: false, reason: "authentication_error", detail: "HTTP 401", httpStatus: 401 });
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it("classifies HTTP 403 as authentication_error", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(textResponse(403, "Forbidden"));
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay });

      const result = await client.getProjectStatus({ analysisId: "a" });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("authentication_error");
    });

    it("classifies HTTP 404 as missing_analysis without retrying", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(textResponse(404, "Not Found"));
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay, maxRetries: 3 });

      const result = await client.getProjectStatus({ analysisId: "a" });

      expect(result).toEqual({ ok: false, reason: "missing_analysis", detail: "HTTP 404: no matching analysis/project", httpStatus: 404 });
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it("classifies a malformed (non-JSON) 200 response as malformed_response", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(textResponse(200, "not json at all"));
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay });

      const result = await client.getProjectStatus({ analysisId: "a" });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("malformed_response");
    });

    it("classifies a 200 response with an unrecognized status field as malformed_response", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(jsonResponse(200, { projectStatus: { status: "WEIRD" } }));
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay });

      const result = await client.getProjectStatus({ analysisId: "a" });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("malformed_response");
    });

    it("classifies a network-level fetch rejection as network_error", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockRejectedValue(new Error("getaddrinfo ENOTFOUND sonarcloud.io"));
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay, maxRetries: 0 });

      const result = await client.getProjectStatus({ analysisId: "a" });

      expect(result).toEqual({ ok: false, reason: "network_error", detail: "getaddrinfo ENOTFOUND sonarcloud.io" });
    });

    it("classifies an unexpected 5xx as api_error", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(textResponse(500, "Internal Server Error"));
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay, maxRetries: 0 });

      const result = await client.getProjectStatus({ analysisId: "a" });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("api_error");
      expect(result.httpStatus).toBe(500);
    });

    it("retries a transient network error up to maxRetries, then succeeds", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>()
        .mockRejectedValueOnce(new Error("ECONNRESET"))
        .mockResolvedValueOnce(jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } }));
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay, maxRetries: 2 });

      const result = await client.getProjectStatus({ analysisId: "a" });

      expect(result).toEqual({ ok: true, status: "OK", conditions: [] });
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it("retries a 5xx up to maxRetries, then gives up and returns the last failure", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(textResponse(503, "Service Unavailable"));
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay, maxRetries: 2 });

      const result = await client.getProjectStatus({ analysisId: "a" });

      expect(fetchFn).toHaveBeenCalledTimes(3); // initial attempt + 2 retries
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("api_error");
    });

    it("never sends the token in the URL or query string", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } }));
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay });

      await client.getProjectStatus({ analysisId: "a" });

      const calledUrl = fetchFn.mock.calls[0][0] as string;
      expect(calledUrl).not.toContain(CONFIG.token);
    });

    it("authenticates via a Basic Authorization header derived from the token, not a custom header", async () => {
      const fetchFn = vi.fn<SonarApiFetchFn>().mockResolvedValue(jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } }));
      const client = new SonarQualityGateClient({ config: CONFIG, fetchFn, delayFn: noDelay });

      await client.getProjectStatus({ analysisId: "a" });

      const init = fetchFn.mock.calls[0][1] as RequestInit;
      const headers = init.headers as Record<string, string>;
      expect(headers.Authorization).toBe(`Basic ${Buffer.from(`${CONFIG.token}:`).toString("base64")}`);
    });
  });
});
