# DEVGUARD AI — Stage 4.12.13 Live Candidate Reliability Report

## Outcome

**Partially complete.** The unified-diff validation remains strict, the local Ollama adapter and isolated-worktree verification were improved, and regression tests pass. No genuine candidate passed validation during the live retries, so there was no live worktree patch application, candidate build/test run, ranking, QA debate, or human approval.

## Rejection diagnosis

The Stage 4.12.12 parser failure was not a parser defect. The raw Qwen response contained blank lines inside a counted hunk without the required leading context-space. The parser correctly rejected the invalid body; accepting or silently repairing it would weaken validation.

The first Stage 4.12.13 live retry, through the prior agent adapter, returned a fenced JSON object despite the prompt requiring bare JSON. Its proposed diff also represented blank context lines as empty lines. Strict proposal parsing rejected the response before patch authorization or worktree creation:

- Provider/model: local Ollama, `qwen2.5-coder:7b`
- Rejection: `MALFORMED_PROPOSAL` — JSON parse failed at the opening Markdown fence.
- Raw response reference: `ollama-response://sha256/98f37dc45f7186dcd022ab510bd78ee17830173ae29ed0504859cdd4126762ca`

The response was retained in `artifacts/stage-4.12/candidate-evidence/live-candidate-2026-12-23T09-16-11-540Z.sqlite`. The database passed `PRAGMA integrity_check`.

## Implementation changes

- Candidate generation now calls only the loopback Ollama chat endpoint with Ollama's JSON-schema `format`, bounded output tokens, and a request timeout. The existing proposal schema is enforced at generation time and parsed again locally.
- Prompt instructions now include approved file contents, explicitly authorized paths, exact hunk-count rules, and the requirement that a blank context line contain one leading ASCII space.
- Responses are not un-fenced, normalized, or otherwise repaired. Rejected response bodies, SHA-256 references, provider/model, timestamps, error codes, and rejection details are recorded when available.
- Candidate worktrees now use detached linked worktrees from the verified base commit even when the primary checkout is dirty. Repository-root identity, commit identity, and a clean candidate baseline are checked. Windows path casing/short-path differences are normalized for the identity comparison.
- Validation command output is persisted to candidate evidence files with output references and hashes. Dependency installation is offline and scripts are disabled. Failed or unavailable evidence remains non-passing.
- Added parser cases for incorrect/truncated hunk counts, empty hunk-body lines, and prose-wrapped diffs. Existing coverage continues to verify creation, deletion, multiple files, path traversal, duplicate sections, and authorization.

## Live generation and execution

- Attempts using the original agent adapter: **1**; rejected for fenced JSON and invalid blank-line hunk representation.
- Retries using Ollama's schema-constrained JSON endpoint: **3**; each returned `MODEL_ERROR` after the 180-second request timeout.
- Accepted genuine candidates: **0**.
- Rejected/failed generations: **4** total in this Stage 4.12.13 retry run.
- Candidate worktrees created for model-generated patches: **0**.
- Candidate patch applications, builds, regression tests, security analyses, rankings, debates, and approvals: **not run**, because no proposal passed generation and validation.
- The timeout attempts and their timestamps are stored in `artifacts/stage-4.12/candidate-evidence/stage-4-12-13-live-2026-12-23T09-27-59-095Z.sqlite`; its integrity check passed.

The separate fake-backend isolation test verified two candidate worktrees start at the same commit, changes do not cross between them, and an uncommitted file in the primary working tree remains untouched and absent from the candidates. This is test evidence only, not a live candidate worktree run.

## Verification

- Focused parser, patch-validator, candidate-generation, and API tests: **47 passed**.
- Final full Vitest suite: **947 passed, 0 failed, 3 skipped** across **76 files**. This is five more passing tests than the Stage 4.12.12 baseline of 942 passed, 0 failed, 3 skipped.
- TypeScript build: passed.
- Targeted ESLint on changed implementation and test files: passed.
- `git diff --check`: passed.

## Changed files for this stage

- `src/orchestration/stage-4-12.ts`
- `tests/unit/orchestration/unified-diff-parser.test.ts`
- `tests/unit/orchestration/stage-4-12-candidate-generation.test.ts`
- `artifacts/stage-4.12/stage-4.12.13-live-candidate-reliability-report.md`
- Live-attempt SQLite evidence under `artifacts/stage-4.12/candidate-evidence/`

All other existing tracked and untracked work was preserved. No commit, push, merge, or deployment was performed. The retained Stage 4.11.7 database and QA execution were not accessed.

## Remaining limitations

- The local model did not return a valid proposal within the three schema-constrained request timeouts.
- No live candidate passed validation, so Stage 4.12.13 acceptance criteria are **not met**.
- No live candidate build, regression suite, static security analysis, coverage/performance measurement, QA debate, ranking, or approval can be claimed.
- The JSON-mode timeout is an environment/model-response limitation; it is recorded as failure rather than converted to a pass.
