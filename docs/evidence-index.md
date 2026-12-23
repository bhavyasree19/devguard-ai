# DEVGUARD AI Evidence Index

This index references repository files that exist. Test fixtures, source code, prior live runs, and current submission checks are labeled separately. A passing test does not validate the quality of model-generated reasoning.

## 1. Build and test evidence

- [Stage 4.11.7.4.2 recovery scope report](../artifacts/stage-4.11.7.4.2/recovery-scope-correction-report.md) — **Proves:** recorded TypeScript build and full test/coverage results (74 files, 934 passed, 3 skipped; 88.14% statements, 78.99% branches, 93.93% functions, 89.81% lines). **Does not prove:** SonarQube or live-model acceptance. **Type:** repository-wide test evidence; coverage is not changed-code coverage.
- [Current coverage summary](../coverage/coverage-summary.json) — **Proves:** the stored project-wide coverage totals. **Does not prove:** that the current documented test command regenerated it or that a changed file meets a threshold. **Type:** generated local test artifact.
- [Current final completion assessment](../artifacts/two-hour-completion/final-completion-assessment.md) — **Proves:** the separately recorded current build, focused test and full-suite results and their limitations. **Does not prove:** future runs will reproduce without the same dependencies/environment. **Type:** test/run report.

## 2. Ten-agent registration

- [Agent definitions and registration functions](../src/orchestration/agent-definitions.ts) — **Proves:** ten stable agent definitions and `registerAllDevguardAgents`. **Does not prove:** all ten agents completed one live workflow. **Type:** implementation.
- [Stage 4.8 agent registration test](../tests/integration/orchestration/stage-4-8-agents.test.ts), [Stage 4.9 registration test](../tests/integration/orchestration/stage-49-agents.test.ts), and [Stage 4.10 registration test](../tests/integration/orchestration/stage-4-10-agents.test.ts) — **Prove:** stage-specific registration helpers return expected definitions. **Do not prove:** live task completion. **Type:** tests.
- [Stage 4.11.5 agent capability matrix](../artifacts/stage-4.11.5/agent-capability-matrix.md) — **Proves:** recorded agent-by-agent outcomes in a partial live acceptance. **Does not prove:** complete acceptance; Code Review failed and downstream steps were not run. **Type:** historical live-model/workflow evidence with limitations.

## 3. Orchestration and persistence

- [Eleven-step workflow definition](../src/orchestration/engineering-workflow.ts) and [engineering coordinator](../src/orchestration/engineering-coordinator.ts) — **Prove:** workflow order, dependencies, coordination APIs, and configured backend boundaries. **Do not prove:** one successful live run. **Type:** implementation.
- [Isolated SQLite continuation test](../tests/integration/orchestration/engineering-coordinator-continuation.test.ts) — **Proves:** the deterministic fixture persists the first four steps, reopens across QA/Security, completes the remaining steps, and checks event/execution lineage. **Does not prove:** live-model output quality. **Type:** deterministic integration test with temporary SQLite.
- [Workflow execution orchestrator tests](../tests/integration/orchestration/workflow-execution-orchestrator.test.ts), [SQLite workflow store tests](../tests/integration/orchestration/sqlite-store.test.ts), and [SQLite execution store tests](../tests/integration/orchestration/sqlite-execution-store.test.ts) — **Prove:** exercised state transitions, persistence, revisions, and execution records. **Do not prove:** production database recovery. **Type:** tests.
- [Stage 4.11.4.5 finalization report](../artifacts/stage-4.11.4.5/stage-4.11.4.5-report.md) — **Proves:** prior finalization behavior and reopen evidence on an isolated copy. **Does not prove:** completion of the later ten-agent acceptance. **Type:** isolated workflow report.

## 4. Recovery and restart

- [Crash-boundary integration tests](../tests/integration/orchestration/recovery-crash-resilience.test.ts) — **Prove:** restart handling for absent, running, ambiguous, terminal, and approval-pending states with isolated test data. **Do not prove:** backend liveness for a real historical call. **Type:** deterministic integration tests.
- [Prior process-kill result](../artifacts/stage-4.11.5/kill-demo/kill-demo-report.json) and [recovery narrative](../artifacts/stage-4.11.5/recovery-evidence.md) — **Prove:** an external process kill of a child using a non-returning deterministic backend left the execution running; the reconciler did not infer success or retry. **Do not prove:** a kill during a live model request. **Type:** isolated deterministic process-kill evidence.
- [Recovery reconciler](../src/orchestration/recovery-reconciler.ts) — **Proves:** the implemented conservative inspection/reconciliation boundary. **Does not prove:** recovery of an ambiguous running backend. **Type:** implementation.

## 5. Developer patch execution

- [Patch executor](../src/orchestration/execution/patch-executor.ts), [patch validation tests](../tests/integration/orchestration/patch-executor.test.ts), and [worktree safety tests](../tests/unit/orchestration/worktree-safety.test.ts) — **Prove:** implemented path/worktree validation and tested patch-application boundaries. **Do not prove:** every model-proposed patch is correct. **Type:** implementation and tests.
- [Stage 4.11.5 actual diff](../artifacts/stage-4.11.5/actual-diff.patch) and [Developer regression test result](../artifacts/stage-4.11.5/developer-regression-tests.json) — **Prove:** a historical disposable-worktree change and its recorded regression tests. **Do not prove:** a current production change. **Type:** historical isolated execution evidence.

## 6. QA and Security

- [QA backend tests](../tests/unit/orchestration/qa-test-intelligence-backend.test.ts), [QA runner](../src/tools/test-runner/qa-test-runner.ts), and [security backend tests](../tests/unit/orchestration/security-analyst-backend.test.ts) — **Prove:** tested contracts and approved-test execution boundaries. **Do not prove:** complete live ten-agent validation or that prior model findings are correct. **Type:** implementation and tests.
- [Stage 4.11.5 report](../artifacts/stage-4.11.5/stage-4.11.5-report.md) — **Proves:** QA and Security steps succeeded in that partial workflow. **Does not prove:** independent validation of Security's High finding or full workflow completion. **Type:** historical live-model evidence with explicit caveats.
- [Stage 4.11.7 QA recovery assessment](../artifacts/stage-4.11.7.2/qa-recovery-assessment.md) — **Proves:** the last recorded QA attempt is running with an unknown backend outcome and no persisted result. **Does not prove:** whether the backend was invoked or completed. **Type:** read-only recovery assessment.

## 7. Code Review grounding

- [Grounding implementation](../src/orchestration/execution/code-review-grounding.ts) and [grounding regression tests](../tests/unit/orchestration/code-review-grounding-regression.test.ts) — **Prove:** implemented quote/source grounding rules and tested edge cases. **Do not prove:** model debate prose is valid or every review is strong.
- [Stage 4.11.6 report](../artifacts/stage-4.11.6/stage-4.11.6-report.md) and [live review evidence](../artifacts/stage-4.11.6/live-review-evidence.json) — **Prove:** a later live review result was persisted after a prior failed attempt. **Do not prove:** a strong review; the successful review returned no findings and cited test evidence only. **Type:** historical live-model evidence, explicitly weak.
- [Stage 4.11.5 report](../artifacts/stage-4.11.5/stage-4.11.5-report.md) — **Proves:** the earlier ten-agent acceptance stopped at a Code Review grounding failure. **Does not prove:** that the later separate workflow recovered that original acceptance. **Type:** historical live-model evidence.

## 8. SonarQube integration

- [Sonar analysis runner tests](../tests/integration/tools/sonar/sonar-analysis-runner.test.ts), [quality-gate client tests](../tests/unit/tools/sonar/sonar-quality-gate-client.test.ts), and [analysis runner](../src/tools/sonar/sonar-analysis-runner.ts) — **Prove:** integration logic and evidence-state handling under mocked scanner/API results. **Do not prove:** an actual scan or quality-gate status for this submission. **Type:** implementation and mocked tests.
- [Stage 4.11.7.4.2 report](../artifacts/stage-4.11.7.4.2/recovery-scope-correction-report.md) and [Stage 4.11.5 quality results](../artifacts/stage-4.11.5/quality-results.json) — **Prove:** Sonar was recorded as not run. **Do not prove:** a passing quality gate. **Type:** explicit NOT_RUN evidence.
- [`sonar-project.properties`](../sonar-project.properties) currently targets the configured `bhavyasree19` project. No scan was run for this submission.

## 9. Stage 4.11.7 limitations and authorization

- [Stage 4.11.7 run-state metadata](../artifacts/stage-4.11.7/run-state.json) — **Proves:** recorded run/database identity metadata. **Does not prove:** QA outcome.
- [Stage 4.11.7.2 recovery assessment](../artifacts/stage-4.11.7.2/qa-recovery-assessment.md) — **Proves:** revision 12, QA attempt 1 running, and unknown backend outcome as last assessed. **Does not authorize:** any state change or retry.
- [Recovery authorization package](../artifacts/stage-4.11.7.4.3/human-recovery-authorization-package.md), [provisioning checklist](../artifacts/stage-4.11.7.4.3/recovery-key-provisioning-checklist.md), and [latest trust provisioning report](../artifacts/stage-4.11.7.4.4/recovery-trust-provisioning-report.md) — **Prove:** required human inputs were absent and production provisioning remains blocked. **Do not prove:** a key was provisioned or a decision signed.
- [Recovery scope report](../artifacts/stage-4.11.7.4.2/recovery-scope-correction-report.md) — **Proves:** the correct signer scope and recorded safeguards/tests. **Does not prove:** production authorization.
- Six-hour autonomy: **no evidence found** in the inspected artifacts. No six-hour claim is made.
