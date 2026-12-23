# Stage 4.14.1 — Six-Hour Run Readiness

## Outcome

The durable run profile is implemented and its start, graceful-stop, and resume lifecycle was exercised with the explicitly selected fixture backend. This verifies restart readiness, not a completed six-hour run. No live Ollama/Qwen run was performed.

## Existing capabilities reused

- `ENGINEERING_WORKFLOW_DEFINITION` and the existing ten-agent `EngineeringWorkflowCoordinator`.
- Existing SQLite workflow/execution stores, transaction coordinator, and `RecoveryReconciler`.
- Existing workflow checkpoints and execution records; no parallel orchestration framework or schema migration was added.

## Implementation

- Added a run manifest and unique run directory under `runs/`, with a run-specific SQLite database.
- Added a duration-bounded runner (default six hours; maximum seven days), periodic heartbeat events, and graceful stop requests that allow an active agent call to settle.
- Added append-only JSONL run events with sequence, duplicate-ID, size, and SHA-256 hash-chain validation.
- Added SQLite integrity and foreign-key verification to the status command.
- Added `start`, `stop`, `resume`, and `status` commands. Live mode uses local `qwen2.5-coder:7b`, requires a clean source checkout and explicit `--allow` repository-relative paths, and executes in a separate Git worktree. Fixture mode must be explicitly selected and uses `FakeAgentExecutionBackend`.
- A completed workflow remains monitored until its actual duration elapses. Restart reconstructs progress from persisted workflow state and does not replay completed work. An uncertain in-flight execution is blocked rather than automatically retried.

## Restart and integrity evidence

The CLI lifecycle check used fixture mode and run ID `stage-4-14-1-20261223104745704-3552f18d`:

1. Started the run with the default six-hour duration; the CLI printed its run ID and database path immediately.
2. The workflow completed all 11 configured steps and persisted its checkpoint and execution records.
3. Requested a graceful stop. The process exited with status `stopped`; the configured duration was not satisfied.
4. Resumed the same run ID and database, then stopped it again.
5. Resume reported `executionsThisSession: 0`; the final status retained all 11 completed step IDs and exactly 11 executions.

Final status reported SQLite integrity `ok`, zero foreign-key violations, checkpoint version 13 at workflow revision 24, and 32 verifiable run events. This was fixture evidence, not live model output.

The focused profile tests cover checkpoint/resume without replay, stop requests, event tampering, duplicate run-directory refusal, and isolated temporary SQLite databases: **3 passed**.

## Verification

- Focused six-hour profile tests: **3 passed**.
- Targeted ESLint on the profile, CLI, and test: **passed**. One promise-executor lint issue found during the final rerun was corrected.
- `git diff --check`: **passed**.
- Full Vitest suite (`npx vitest run --maxWorkers=2`): **955 passed, 1 failed, 3 skipped** across 77 files. The failure is `tests/integration/orchestration/sqlite-store.test.ts` — “copies the compiled schema and initializes from project and isolated deployments.” Its compiled store rejects the application tables as unexpected; its subprocess also expects schema version 6. This failure remains unresolved.
- Project build (`npm.cmd run build`): **failed** with TypeScript diagnostics in the existing dirty `src/orchestration/stage-4-12.ts`, including invalid row casts, sorting a readonly array, nullability, an undefined `error`, and mismatched candidate/debate types. The build therefore did not complete its schema-copy step.

## Start, stop, resume, and status

From the repository root, an explicitly labeled fixture run (default duration is 360 minutes):

```powershell
npm.cmd run six-hour -- start --task "Describe the engineering task" --mode fixture
npm.cmd run six-hour -- stop <run-id>
npm.cmd run six-hour -- resume <run-id>
npm.cmd run six-hour -- status <run-id>
```

For a live local-model run, use a clean checkout and explicitly authorize each repository-relative path:

```powershell
npm.cmd run six-hour -- start --task "Describe the engineering task" --mode ollama-live --allow README.md
```

Live mode is not represented by the fixture results above. It requires the local Ollama service/model to be available; this workspace is currently dirty, so it does not meet the live-run clean-checkout precondition.

## Remaining limitations

- No real six-hour execution has elapsed; the lifecycle verification was intentionally stopped early.
- No live Ollama/Qwen execution was performed or verified.
- The full suite still has one compiled SQLite schema test failure, and the project build is blocked by TypeScript errors in Stage 4.12 code.
- Performance and coverage evidence, and model-generated work, are not established by fixture-mode results.
