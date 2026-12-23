/**
 * Stage 4.5.1 investigation script — NOT run by `npm test`/`npm run build`.
 *
 * Runs three increasingly explicit experiments against the real Tirion CLI
 * + local Ollama (qwen2.5-coder:7b), invoked with EXACTLY the same flags
 * TirionCodingBackend.buildArgs() builds (verified by reading that file;
 * duplicated here only so every raw result-json field can be inspected
 * directly — TirionCodingBackend itself is not modified or bypassed in
 * spirit, just called with the same arguments outside the typed-result
 * narrowing so nothing is hidden from this report).
 *
 * Everything happens in a disposable git repo/worktrees under a temp
 * directory; devguard-ai's own source is never touched.
 *
 * Run manually:  npx tsx scripts/investigate-tirion-tool-use.ts
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EDIT_TOOL_NAMES = [
  "apply_patch", "write_file", "notebook_edit", "plan_patch", "checkpoint_restore", "browser_save_download",
] as const;

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

interface RawResult {
  readonly outcome?: { readonly status?: string };
  readonly exit_code?: number;
  readonly final_text?: string;
  readonly error?: string;
  readonly provider?: string;
  readonly configured_model?: string;
  readonly approval_bypass?: boolean;
  readonly permissions?: { readonly denied?: number };
  readonly tools?: { readonly calls?: number; readonly successes?: number; readonly errors?: number; readonly denials?: number };
}

function runTirion(prompt: string, worktreeDir: string, allowFileEdits: boolean): { processExitCode: number | null; stdout: string; stderr: string } {
  const args = [
    "--prompt", prompt,
    "--build-provider-profile", "ollama",
    "--build-base-model", "qwen2.5-coder:7b",
    "--access", "workspace",
    "--prompt-permission-mode", "fail-on-ask",
    "--format", "result-json",
    "--quiet",
    "--ephemeral",
    "--timeout", "540",
  ];
  if (!allowFileEdits) {
    for (const tool of EDIT_TOOL_NAMES) args.push("--deny-tool", tool);
  }
  const result = spawnSync("tirion", args, { cwd: worktreeDir, encoding: "utf8", windowsHide: true });
  return { processExitCode: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function runExperiment(label: string, prompt: string, repoDir: string, root: string, allowFileEdits: boolean): Promise<void> {
  console.log(`\n================ Experiment ${label} ================`);
  console.log(`Prompt: ${prompt}`);
  console.log(`allowFileEdits: ${allowFileEdits}`);
  const worktreeDir = join(root, `worktree-${label}`);
  git(["worktree", "add", "-b", `experiment/${label}`, worktreeDir, "main"], repoDir);

  const before = Date.now();
  const { processExitCode, stdout, stderr } = runTirion(prompt, worktreeDir, allowFileEdits);
  const elapsedSeconds = Math.round((Date.now() - before) / 1000);

  let parsed: RawResult | null = null;
  try {
    parsed = JSON.parse(stdout.trim()) as RawResult;
  } catch {
    console.log("  Could not parse stdout as JSON. Raw stdout:", stdout);
  }

  console.log(`  elapsed: ${elapsedSeconds}s, process exit code: ${processExitCode}`);
  if (parsed) {
    console.log(`  provider: ${parsed.provider}, configured_model: ${parsed.configured_model}`);
    console.log(`  outcome.status: ${parsed.outcome?.status}, exit_code (reported): ${parsed.exit_code}`);
    console.log(`  tools.calls: ${parsed.tools?.calls}, tools.successes: ${parsed.tools?.successes}, tools.denials: ${parsed.tools?.denials}`);
    console.log(`  permissions.denied: ${parsed.permissions?.denied}, approval_bypass: ${parsed.approval_bypass}`);
    console.log(`  final_text: ${JSON.stringify(parsed.final_text ?? parsed.error)}`);
  }
  if (stderr.trim()) {
    console.log("  stderr (diagnostics only):", stderr.trim().slice(0, 1000));
  }

  const diffStat = git(["diff", "--stat"], worktreeDir).trim();
  const diffFull = git(["diff"], worktreeDir).trim();
  const statusPorcelain = git(["status", "--porcelain"], worktreeDir).trim();
  console.log("  git diff --stat:", diffStat || "(empty)");
  if (diffFull) console.log("  git diff:\n" + diffFull.split("\n").map((line) => "    " + line).join("\n"));
  console.log("  git status --porcelain:", statusPorcelain || "(clean)");
  console.log(`  ACTUAL requested action occurred: ${diffStat.length > 0 || statusPorcelain.length > 0 ? "YES (filesystem changed)" : "NO (filesystem unchanged)"}`);
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "devguard-tirion-investigate-"));
  try {
    const repoDir = join(root, "sample-repo");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(
      join(repoDir, "src", "pricing.js"),
      [
        "const UNUSED_DISCOUNT_LABEL = \"SUMMER_SALE\";",
        "",
        "function applyTax(price, taxRate) {",
        "  return price + price * taxRate;",
        "}",
        "",
        "module.exports = { applyTax };",
        "",
      ].join("\n"),
      "utf8",
    );
    git(["init", "-q", "-b", "main"], repoDir);
    git(["config", "user.email", "investigate@example.com"], repoDir);
    git(["config", "user.name", "Investigate"], repoDir);
    git(["add", "."], repoDir);
    git(["commit", "-q", "-m", "Initial sample"], repoDir);

    await runExperiment(
      "A",
      "Open src/pricing.js and report exactly one finding about it: either its line count or its function name. Do not edit any file.",
      repoDir, root, false,
    );

    await runExperiment(
      "B",
      "Create a new file named notes.txt in the repository root containing exactly this single line of text, nothing else: HELLO_FROM_TIRION",
      repoDir, root, true,
    );

    await runExperiment(
      "C",
      "Open src/pricing.js. It defines a constant named UNUSED_DISCOUNT_LABEL that is never referenced anywhere in the file. Delete that one line and save the file. Do not change anything else.",
      repoDir, root, true,
    );

    console.log("\n================ Final checks ================");
    for (const label of ["A", "B", "C"]) {
      const worktreeDir = join(root, `worktree-${label}`);
      const content = readFileSync(join(worktreeDir, "src", "pricing.js"), "utf8");
      console.log(`${label}: UNUSED_DISCOUNT_LABEL still present in src/pricing.js = ${content.includes("UNUSED_DISCOUNT_LABEL")}`);
    }
    console.log("main branch log (should still be exactly 1 commit):", git(["log", "--oneline", "main"], repoDir).trim());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error("INVESTIGATION SCRIPT FAILED:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
