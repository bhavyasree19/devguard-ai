# Stage 4.11.5 - Recovery evidence

## 1. Real process-kill demo (new, this stage)
Script: `scripts/run-stage-4-11-5-kill-demo.ts`. Report: `artifacts/stage-4.11.5/kill-demo/kill-demo-report.json`. A first identical run before a lint-only edit is kept in `kill-demo-run-1-prelint/`.

What happened:
- A fresh database and fresh workflow `stage-4-11-5-kill-demo` were created. The acceptance workflow and every earlier database were not touched.
- A parent spawned a child process that started an execution through the real `AgentExecutionAdapter`, orchestrator and SQLite stores.
- The backend was a **deterministic test backend that never returns (no model)**. It was needed because killing a real acceptance step would permanently block it (`maxAttempts` is 1).
- The child persisted a `running` execution (`9a07e1a1-b54b-4915-9399-d8655bb92c90`, attempt 1). The parent confirmed that from the database, then killed the child from outside with `child.kill()`. Exit was by signal, code null, so no exit handler ran.
- The parent reopened the database and ran the real `RecoveryReconciler`.

Results (all six checks true):
- running execution was persisted before the kill;
- the child was terminated externally;
- the execution is still `running` afterwards, and no success was inferred;
- there is exactly one execution and no automatic retry;
- recovery classified the workflow `resumable` and reconciled with outcome `unchanged`.

Limit: this proves crash-boundary behaviour of the persistence and recovery layers. It does not prove a kill during a real Ollama-backed agent.

## 2. Earlier evidence (previous stages, unchanged)
- Stage 4.11.4.4: nine crash-boundary integration tests with simulated interruptions, plus an `interrupted-analysis` execution on the v6 copy.
- Stage 4.11.4: an earlier crash-child where the child exited by itself (code 86) at the backend boundary.
- Stage 4.11.4.5: `finalizeWorkflow` on the v6 copy is idempotent, writes one `workflow.completed` event, and was verified after reopen.

## 3. Failure handling observed in the acceptance run
- Code Review failed validation (`UNGROUNDED_REVIEW_EVIDENCE`). The failure and the rejected model output are persisted in `diagnostics/code-review-270a791c-5389-4243-8f37-262e773e6470.json`.
- The workflow was not advanced past the failed step, no retry was made, and no retry limit was raised.
- Database state after the failure: workflow status `running`, revision 19, seven steps completed, code-review execution `failed`. The workflow was not marked `failed` by the orchestrator; no downstream step started.
