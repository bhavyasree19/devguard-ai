# Stage 4.11.7.2 — Stranded QA Execution Recovery Assessment

## Executive decision

**Recommendation: Option C — require human intervention.**

The database proves the QA step and its execution were started, but does not establish whether the QA backend was invoked, whether any approved tests ran, or whether the backend completed before its result could be persisted. The absence of a live continuation process is not evidence that QA never ran. Do not retry, mark the execution failed, or continue downstream based on the available evidence.

This assessment is read-only with respect to the Stage 4.11.7 database. It makes no recovery decision on the user's behalf.

## 1. Workflow and database identifiers

| Item | Persisted value |
|---|---|
| Workflow run ID | `engineering-acceptance-4-11-7-20261223053558-857a54f0` |
| Workflow ID | `devguard-engineering-workflow` |
| Database | `artifacts/stage-4.11.7/engineering-acceptance.sqlite` |
| Database schema metadata version | `6` |
| Workflow status / revision | `running` / `12` |
| Workflow updated at | `2026-12-23T05:51:03.742Z` |
| QA step | `qa-validation` / agent `qa-test-intelligence` |
| QA execution ID | `8c6d4675-4968-4af2-91ae-c1b6b9020758` |
| QA attempt / status | `1` / `running` |
| QA execution started at | `2026-12-23T05:51:03.742Z` |

SQLite reported `integrity_check = ok` and no foreign-key violations. The workflow has no persisted checkpoint rows.

## 2. Persisted execution and event history

The workflow state records these completed steps:

| Step | Execution ID | Persisted status | Attempt |
|---|---|---:|---:|
| requirements | `69203ee0-265a-44ff-950b-5c862df914ed` | succeeded | 1 |
| architecture-impact | `cd55abce-d85c-4be5-85ad-40000ea3d9a1` | succeeded | 1 |
| manager-plan | `21b870f7-31af-472f-927c-424ea50f5d1a` | succeeded | 1 |
| development | `b1f413b9-2944-47e8-9fc1-35a9dbe9e70a` | succeeded | 1 |
| qa-validation | `8c6d4675-4968-4af2-91ae-c1b6b9020758` | running | 1 |

The QA step's `executionHistory` agrees with its current pointer and the `agent_executions` row: attempt 1, non-retry, no parent, status `running`. The execution row has no `completedAt`, `output`, or `error`; its persisted revision is 2. The workflow's `completedStepIds` includes only the four steps above.

There are nine lifecycle events. Sequences 1–8 are the start and completion events for the four completed steps. Sequence 9 is:

| Sequence | Event ID | Type | Timestamp | Payload |
|---:|---|---|---|---|
| 9 | `8c6d4675-4968-4af2-91ae-c1b6b9020758-started` | `step.started` | `2026-12-23T05:51:03.742Z` | `stepId: qa-validation` |

No QA `step.completed` or `step.failed` event exists. Security, Performance, Code Review, Release/CI, Recovery Documentation, and Manager-final are all still pending.

The database has one approved **manager-plan** approval, decided by the recorded actor `bhavyasree`. That is not a QA recovery approval. The retry-override table has no rows for this run, and the retry-override approval audit table has zero rows.

## 3. Backend invocation and completion evidence

### Confirmed

- The orchestrator persisted QA's `step.started` event and the running execution at `2026-12-23T05:51:03.742Z`.
- `retry-output.log` records the separate Developer backend invocation `51e4de9b-8528-4693-9dff-99ca2df3e202` as unpersisted and records the five fixed regression tests as passed. This is Developer evidence, not QA evidence.
- `continue-output.log` records the earlier Developer regression failure and stop; it does not contain a QA result.
- The Stage 4.11.7 artifact inventory contains no QA-specific backend output, error result, QA test report, or completion log. Searching its text artifacts for the QA execution ID and QA-specific output found no such record.
- No matching continuation, QA-runner, or Stage 4.11.7 worktree process was observed during this assessment. No `devguard-qa-run-*` report artifact was found in the temporary-directory timestamp window around the QA start.

### Unknown

The persisted start event is **not** proof that the QA backend was invoked. `AgentExecutionAdapter.execute()` commits the start transaction before it invokes the backend. A process could have stopped in that gap. Alternatively, the backend could have been invoked and interrupted, or could have returned a result that was not committed. The execution row and event history cannot distinguish those cases.

The configured QA implementation uses the local Ollama provider (`qwen2.5-coder:7b`) and, if its model output recommends allowlisted tests, can launch Vitest through `QaTestRunner`. The runner accepts only repository-derived approved test IDs and does not accept a model-supplied shell command. No QA-specific provider log or child-process report was found, so neither an Ollama call nor a test-run invocation/result is established. A current process check cannot establish what ran historically.

**Classification:** unknown / ambiguous. “Completed and persisted” is ruled out by the database. “Never invoked,” “invoked but interrupted,” and “completed but not persisted” cannot be distinguished from the available evidence; none should be asserted as fact.

## 4. Recovery implementation and state-machine assessment

### Execution boundary and persistence

- `WorkflowExecutionOrchestrator.startStepExecution()` atomically creates and starts the execution, moves the workflow step to `running`, increments the workflow revision, and records `step.started`.
- `AgentExecutionAdapter` invokes the backend only after that transaction commits, with no SQLite transaction open during the call.
- A resolved backend success or failure is persisted through `completeStepExecution()` or `failStepExecution()`. Those operations atomically update the execution and workflow state and append the matching lifecycle event.
- A thrown/rejected backend call is deliberately propagated without inventing a result. The execution remains `running`. A process interruption after backend completion but before the persistence transaction likewise leaves no output or completion evidence in SQLite.

### Recovery behavior

- `RecoveryReconciler.inspectRecoverableRuns()` classifies a running step with a running execution as `resumable`, while stating that liveness cannot be inferred from persisted state alone.
- `reconcileWorkflow()` only repairs a running workflow step when its matching execution is already terminal (`succeeded` with valid completion data, or `failed` with completion data). It leaves running, pending, cancelled, missing, or inconsistent executions unchanged. It never invokes or retries an agent.
- `EngineeringWorkflowCoordinator.continueFromDeveloperSuccess()` checks for a running step before selecting a next step. It continues only when the reconciler classifies the step as safely reconcilable; otherwise it returns blocked. Thus, if called against the current state, the existing continuation path should block on the running QA record rather than invoke QA again.
- The existing crash-resilience tests explicitly cover interruption before backend invocation, an in-flight call, a backend return before persistence, and preserving an ambiguous running execution. The continuation integration test verifies that an ambiguous running execution blocks without making backend calls.

### Retry and approval constraints

QA's registered execution policy is `maxAttempts: 1`. A normal retry requires the step to be failed and enforces the configured limit. The current one-time retry override path is restricted to the Architecture Analyst and does not authorize QA. There is no persisted QA failure, QA retry approval, or QA override. Therefore:

- The current running attempt cannot be retried through the normal retry path.
- Marking attempt 1 failed would exhaust QA's configured limit; it would not itself authorize a second QA attempt.
- No attempt-limit change, override, or approval is present or authorized here.

### Revision, event, and transaction integrity

The workflow revision is 12 and the lifecycle event sequence ends at 9. Revision and event sequence are separate: state changes increment workflow revision, while event-only appends do not. Existing completion/failure and safe reconciliation paths use the transaction coordinator and optimistic revision/event-sequence checks. A manual SQL status edit would bypass those invariants and is not a supported recovery.

## 5. Recovery options

### Option A — recover persisted completion

**Not supported by current evidence.** The QA execution has no persisted output or `completedAt`, and no trustworthy QA result artifact was found. The reconciler can recover a workflow step from an already-persisted successful execution, but this execution is still `running`. Do not infer completion from elapsed time, the Developer test pass, or the absence of a process.

### Option B — mark interrupted/failed

**Not currently justified.** The current evidence does not establish that the QA backend did not complete or that no result can still be recovered. The existing orchestrator has an atomic `failStepExecution()` transition for a running execution, but it represents a failure; the workflow has no separate persisted “interrupted/unknown” outcome. Use that failure transition only if an authoritative check establishes that the backend and any child test process have stopped and no successful result is recoverable, and a human explicitly authorizes recording the failure. Doing so will leave the workflow blocked at QA; the configured one-attempt limit prevents an automatic retry.

### Option C — require human intervention

**Recommended.** Before changing state, an operator should examine any authoritative local Ollama/provider logs and QA child-process/test-run evidence covering the interval after `2026-12-23T05:51:03.742Z`, and determine whether a result exists and whether all relevant processes have stopped. If that evidence is unavailable or inconclusive, retain the current state and treat the workflow as blocked pending an explicit human decision.

## 6. Recovery implementation review

No code change is needed to prevent an unsafe duplicate in the existing continuation path: it blocks on the persisted running execution. The current code is insufficient to determine a backend outcome that was never persisted; no state-machine change alone can reconstruct that missing fact.

For future automatic recovery of such cases, the smallest reliable design would require a backend-supported idempotency/operation reference and a durable way to query or retrieve the operation's terminal result after restart. A status flip or timeout-based retry would not be safe:

1. Persist an invocation/operation reference atomically with the started execution and event.
2. Invoke the backend outside the database transaction using that same idempotency reference.
3. On restart, query the backend by reference. Persist a verified terminal result through the existing execution/workflow transaction; if the backend cannot establish an outcome, remain blocked for human intervention.
4. Preserve conditional revision checks and event sequencing; ensure concurrent recovery workers cannot both dispatch or persist the same operation.

Likely implementation scope for a separately authorized future change:

- `src/orchestration/execution/agent-execution-backend.ts` and `execution-contracts.ts`: operation identity and result-lookup contract.
- `src/orchestration/agent-execution-adapter.ts`: durable dispatch/result boundary.
- `src/orchestration/persistence/sqlite-execution-store.ts` (and an additive migration if the persisted contract changes): invocation/receipt persistence.
- `src/orchestration/workflow-execution-orchestrator.ts`, `recovery-reconciler.ts`, and `engineering-coordinator.ts`: guarded recovery integration without replaying an unresolved call.
- `src/orchestration/execution/qa-test-intelligence-backend.ts` and `src/tools/test-runner/qa-test-runner.ts`: expose trustworthy provider and child-test completion evidence where supported.
- Recovery/crash-resilience and adapter integration tests using real SQLite: interruption before dispatch, after dispatch, during provider work, after provider return but before persistence, after child-process exit, concurrent recovery, and backend-unknown behavior.

If the backend cannot look up or deduplicate an operation, the correct fallback remains human intervention; a generic retry/recovery mechanism cannot guarantee no duplicate call.

## 7. Exact human authorization required

No recovery action is authorized by this assessment. Before any database mutation or agent execution, the workflow owner must explicitly choose and authorize one of these bounded actions for workflow `engineering-acceptance-4-11-7-20261223053558-857a54f0` and execution `8c6d4675-4968-4af2-91ae-c1b6b9020758`:

1. **Recover completion:** provide authoritative backend output for this exact execution and authorize persisting that verified result through the supported completion path; or
2. **Record failure:** confirm the backend and child processes are stopped and no completion can be recovered, then authorize the supported atomic failure transition, understanding that the workflow will remain blocked and QA's attempt limit is exhausted; or
3. **Leave blocked:** authorize no state change while evidence remains unavailable or ambiguous.

Any desire to run QA again or continue downstream after a failed QA attempt requires a separate explicit policy decision. This assessment grants no such authorization.

## 8. Deliberately not performed

- No QA, Developer, Ollama, Qwen, or other model/backend invocation.
- No downstream agent execution.
- No automatic retry, attempt-limit change, or retry override creation/consumption.
- No approval creation or decision.
- No SQLite write, migration, direct SQL update, or manual workflow/execution status change.
- No recovery implementation or patch application.
- No change to prior-stage artifacts or the retained Stage 4.11.7 database.
- No commit, push, merge, or deployment.

Only this requested assessment report was created.

## 9. Read-only database integrity check

The Stage 4.11.7 database was opened read-only. Before and after this assessment, the main SQLite file SHA-256 was `24f513548bd95de85c6b7382482ebac6f8653f6b9a03809fb49ed0296ea55eb0`; the WAL file SHA-256 was `bb7fe1527fb39b1f52adca7fdf351a274a52b7973305f8d7e3516d1ae831460e`. The database remained at schema metadata version 6, workflow revision 12, and QA attempt 1 running. Integrity and foreign-key checks passed.
