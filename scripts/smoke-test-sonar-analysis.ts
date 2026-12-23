/**
 * Manual live smoke test for Stage 4.7 (SonarQube Cloud integration).
 *
 * NOT run by `npm test`/`npm run build` — requires real SONAR_TOKEN,
 * SONAR_PROJECT_KEY and SONAR_ORGANIZATION (via .env or the environment)
 * and real network access to sonarcloud.io. Run manually:
 *
 *   npx tsx scripts/smoke-test-sonar-analysis.ts
 *
 * Real flow: loadSonarConfig -> SonarScannerService (real child process,
 * real @sonar/scan CLI) -> SonarQualityGateClient (real SonarQube Cloud
 * Web API) -> SonarAnalysisEvidenceSchema. Never prints the token. Never
 * fabricates a passing gate: exits non-zero unless the scanner actually
 * succeeded AND the real quality gate actually reports "OK". If DNS/
 * network access is unavailable, the resulting NETWORK_FAILURE/TIMEOUT
 * evidence is printed honestly and the script still exits non-zero —
 * nothing here is patched up to look like a live success.
 */
import "dotenv/config";
import { execFileSync } from "node:child_process";
import { loadSonarConfig, describeSonarConfigFailure } from "../src/config/sonar-config";
import { runSonarAnalysis } from "../src/tools/sonar/sonar-analysis-runner";

function gitValue(args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: process.cwd(), encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  console.log("================ Stage 4.7 SonarQube Cloud live smoke test ================");

  const loaded = loadSonarConfig();
  if (!loaded.ok) {
    console.error("Configuration is missing or invalid:", describeSonarConfigFailure(loaded));
    process.exitCode = 1;
    return;
  }
  const { config } = loaded;
  console.log(`Config OK: projectKey=${config.projectKey} organization=${config.organization} token=present(length=${config.token.length})`);

  const branch = gitValue(["rev-parse", "--abbrev-ref", "HEAD"]);
  const commitSha = gitValue(["rev-parse", "HEAD"]);
  console.log(`branch=${branch ?? "(unknown)"} commitSha=${commitSha ?? "(unknown)"}`);

  console.log("\nRunning real scanner against the current working tree... (this may take up to a few minutes)");
  const evidence = await runSonarAnalysis({
    workingDirectory: process.cwd(),
    config,
    branch,
    commitSha,
    scanner: { timeoutMs: 5 * 60 * 1000 },
    cePollTimeoutMs: 2 * 60 * 1000,
  });

  console.log("\nSanitized evidence (never contains the token):");
  console.log(JSON.stringify(evidence, null, 2));

  const passed = evidence.scannerStatus === "SUCCEEDED" && evidence.qualityGateStatus === "OK";
  console.log(`\nScanner status: ${evidence.scannerStatus}`);
  console.log(`Quality gate status: ${evidence.qualityGateStatus}`);
  console.log(`Overall result: ${passed ? "PASS" : "NOT PASSING"}`);
  if (!passed && evidence.error) {
    console.log(`Reported error (stage=${evidence.error.stage}): ${evidence.error.code}: ${evidence.error.message}`);
  }

  process.exitCode = passed ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error("\nSMOKE TEST SCRIPT FAILED:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
