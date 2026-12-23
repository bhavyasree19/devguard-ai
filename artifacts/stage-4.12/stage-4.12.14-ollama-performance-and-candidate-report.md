# DEVGUARD AI — Stage 4.12.14 Ollama Performance and Candidate Report

## Outcome

**Partially complete; acceptance criteria are not met.** Local Qwen was reachable and returned valid schema-constrained JSON in the minimal probe. It did not produce an applicable candidate. One generated proposal described a README change but contained a context-only hunk; the isolated worktree's `git apply --check` rejected it. A later request was truncated at its output-token limit. No patch was applied, and no candidate build or regression validation was run.

## Environment and minimal inference

- Ollama `0.40.25` responded at `http://127.0.0.1:11434`; `qwen2.5-coder:7b` was installed (approximately 4.68 GB) and initially unloaded.
- The diagnostic environment reported approximately 32.96 GB memory, with 10.60 GB free. The model metadata reports a 32K context; candidate requests used a 4096-token context and CPU runtime.
- A minimal JSON-schema request returned valid JSON: cold non-streaming took 9.38 s (7.47 s model load, 0.64 s prompt evaluation, 1.17 s generation). A warm streaming request returned valid JSON in 1.24 s. These were successful diagnostic probes, not candidate generation.
- The measurements do not isolate streaming as a causal performance difference because the requests also differed in model warm/cold state.

## Implementation changes

- Bounded Ollama requests with configurable timeout (maximum 300 s), keep-alive, context size, output-token limit, and per-file context size. Defaults are 120 s, `10m`, 4096 context tokens, 512 output tokens, and 512 context characters per file.
- Reduced candidate context to task-relevant README lines and recorded request character/byte counts and runtime settings with generation evidence.
- Preserved strict JSON, proposal-schema, diff, and path authorization checks; model output is not stripped, normalized, or silently repaired.
- Fixed Windows npm invocation by using the Node executable and the fixed npm CLI path rather than spawning `npm.cmd`.
- Fixed candidate-validation persistence ordering so validation rows are saved only after their candidate row, preserving SQLite foreign-key integrity.
- Fixed the unified-diff parser to reject context-only hunks. Such a hunk has no actual change and Git rejected the live output. The prompt now also explicitly requires additions or deletions in every hunk.
- Updated the focused-context test fixture to include the blank quote line that the selector legitimately sends as context.

## Live Qwen attempts

Seven bounded candidate attempts were persisted under `artifacts/stage-4.12/candidate-evidence/`. All used local Ollama and `qwen2.5-coder:7b`; none produced an accepted candidate.

| Attempt | Result |
| --- | --- |
| `10-00-14-662Z` | 256-token output limit reached; response was truncated JSON (`done_reason: length`). |
| `10-01-29-804Z` | 512-token output limit reached; response was truncated JSON (`done_reason: length`). |
| `10-05-29-816Z` | Rejected: prose appeared in the hunk body without a unified-diff prefix. |
| `10-07-47-145Z` | Rejected: hunk appeared without required file headers. |
| `10-10-06-009Z` | Rejected: a changed README line lacked the required context/addition/deletion prefix. |
| `10-13-15-856Z` | Schema-valid proposal, but its hunk contained only unchanged context. The prior parser accepted it; isolated `PatchExecutor` execution recorded `git apply --check` failure: `corrupt patch at line 7`. No patch was applied. |
| `10-19-02-562Z` | Rejected: response was truncated JSON at the 512-token limit (`done_reason: length`); inference took 105.65 s. |

The `10-13-15-856Z` attempt used a 3715-character request and completed in 33.62 s (7.58 s prompt evaluation, 25.96 s generation, 161 generated tokens). Its raw response reference is `ollama-response://sha256/40143cba53ec2e7d409e61190cbf47349a19c7098e963dc80e9d22a1a14461e6`. The generated diff contained no `+` or `-` hunk lines. A parser regression test now rejects this no-op patch before execution.

Raw responses, timing metadata, requests and candidate records are retained in the corresponding `stage-4-12-14-live-*.sqlite` files. The failed apply output and its evidence hash are retained at `artifacts/stage-4.12/candidate-evidence/simulation-936254b8-f675-402a-a993-fe82b88269da/candidate-21b824ef-f79d-4eed-a2f8-3f04df802cb3/worktree-patch.txt`.

## Candidate execution and evidence

- Schema-valid proposals: **1**.
- Proposals previously accepted by the diff parser: **1**, subsequently shown to be a no-op/context-only hunk; **0** pass the corrected parser.
- Accepted/applicable candidates: **0**.
- An isolated candidate worktree was used for the schema-valid attempt. `PatchExecutor`'s `git apply --check` failed; no patch was applied. The attempt persisted timestamps, command identity, exit code, output reference and SHA-256 evidence in SQLite.
- Candidate build, regression suite, static security analysis, coverage, performance measurement, ranking and QA debate were not run because no candidate patch passed. Their evidence remains missing, not passing.
- No live candidate was recommended or approved. Human approval remains mandatory.

## Verification

- Focused parser and candidate-generation tests: **36 passed**.
- Full Vitest suite: **953 passed, 0 failed, 3 skipped**, across **76 files**. Compared with the supplied Stage 4.12.13 baseline of 947 passed, 0 failed, 3 skipped: six additional passing tests, with no new failures.
- TypeScript build: passed.
- Targeted ESLint on the changed Stage 4.12 files: passed.
- `git diff --check`: passed (Git emitted only existing LF-to-CRLF working-copy warnings).

## Files changed for this stage

- `src/orchestration/stage-4-12.ts`
- `src/orchestration/execution/unified-diff-parser.ts`
- `tests/unit/orchestration/stage-4-12-candidate-generation.test.ts`
- `tests/unit/orchestration/unified-diff-parser.test.ts`
- `artifacts/stage-4.12/stage-4.12.14-ollama-performance-and-candidate-report.md`
- Live-attempt SQLite and worktree validation evidence under `artifacts/stage-4.12/candidate-evidence/`

Other existing tracked and untracked work was preserved. No commit, push, merge, or deployment was performed. No retained Stage 4.11.7 database, WAL/SHM file, or unresolved QA execution was modified.

## Remaining limitations

- Qwen's candidate responses were inconsistent: the requests either reached the output-token ceiling, omitted required diff syntax, or produced a no-op hunk.
- No genuine model-generated patch passed strict validation and isolated application. Stage 4.12.14 is therefore **partially complete**, not accepted.
- Without an applicable candidate, end-to-end candidate build/test/security evidence, comparative ranking, debate, coverage/performance results, and human approval cannot be claimed.
