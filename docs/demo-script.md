# DEVGUARD AI — Three-Minute Demo

**Mode:** deterministic orchestration using test backends; no live AI calls.

**Goal:** demonstrate registered roles, the persisted eleven-step workflow, and restart continuation without overstating provider or production validation.

The demo commands operate from the repository root. The integration fixture creates a uniquely named temporary SQLite database under the operating system temp directory and removes it after the test. It does not open the retained Stage 4.11.7 database. Do not run `scripts/run-stage-4-11-5-kill-demo.ts`; its historical result is evidence, not a demo command.

| Time | Demonstration |
|---|---|
| 0:00–0:25 | **Introduce the problem.** In VS Code, show the project identity and [problem/solution](../README.md#the-problem) sections of the README. **Narration:** “AI can generate code without proving it is safe, tested, reviewed, or recoverable. DEVGUARD coordinates explicit engineering roles and records execution evidence around a change.” **Proves:** intended product scope. **Does not prove:** any autonomous or live-model run. |
| 0:25–0:55 | **Show the registry.** In the integrated PowerShell terminal at the repository root, run the registration command below. **Expected:** JSON with `count: 10` and ten distinct agent IDs. **Narration:** “These are ten registered specialist definitions. Registration confirms the roles are available; it does not mean all ten completed a live workflow.” **Proves:** runtime registration. **Does not prove:** agent quality or live task completion. |
| 0:55–1:35 | **Run the deterministic workflow.** Run the isolated continuation test below and show the actual Vitest summary. **Expected:** 1 test file passed; 7 tests passed. The fixture persists the first four workflow steps, closes/reopens SQLite across QA and Security, completes the remaining seven steps, and asserts final state and lineage. **Narration:** “This exercises the actual coordinator and SQLite stores with deterministic fake backends. The fixture proves orchestration and restart behavior, not model reasoning.” **Proves:** eleven-step orchestration and close/reopen continuation in the fixture. **Does not prove:** live AI execution, external provider availability, or correctness of model output. |
| 1:35–2:15 | **Show persistence and recovery boundaries.** Open [the continuation test](../tests/integration/orchestration/engineering-coordinator-continuation.test.ts) at its restart/lineage assertions and [the historical kill report](../artifacts/stage-4.11.5/kill-demo/kill-demo-report.json). State clearly that the report describes a separate, already-completed process-kill test using a deterministic non-returning backend. **Narration:** “Workflow events and execution records are persisted separately with lineage. Recovery leaves an ambiguous running execution unchanged rather than assuming success or automatically retrying.” **Proves:** deterministic persistence/restart checks and historical deterministic process-kill evidence. **Does not prove:** a live-model crash or recovery of the retained Stage 4.11.7 QA attempt. |
| 2:15–2:40 | **Show verification.** Open [Reproducibility](./reproducibility.md) and [the evidence index](../artifacts/final-submission/evidence-index.md). Show the recorded build and full-suite results; do not spend the demo waiting for the full suite. **Expected recorded result:** build passed; full suite reported 74 files, 934 passed, 3 skipped. **Narration:** “The recorded test suite is green, while SonarQube and six-hour autonomy remain unverified.” **Proves:** the linked repository test record and current reproducibility path. **Does not prove:** a SonarQube gate, live acceptance, or future test results. |
| 2:40–3:00 | **Close with limits.** Show [the readiness report](../artifacts/final-submission/final-readiness-report.md). **Narration:** “This is a conditional prototype demo. The retained QA run is unresolved; production recovery-key provisioning is blocked; live autonomy and sponsor evidence are pending. Our promise is not just to generate code, but to prove what the system actually did.” **Proves:** the submission's status and disclosed blockers. **Does not claim:** production readiness or completed sponsor requirements. |

## Commands shown in the demo

Run these from the `devguard-ai` repository root in PowerShell:

```powershell
npx tsx -e "import { AgentRegistry } from './src/orchestration/agent-registry'; import { registerAllDevguardAgents } from './src/orchestration/agent-definitions'; const registry = new AgentRegistry(); registerAllDevguardAgents(registry); const agents = registry.getAll().map(agent => agent.id).sort(); console.log(JSON.stringify({ count: agents.length, agents }, null, 2)); if (agents.length !== 10) process.exit(1);"

npx vitest run tests/integration/orchestration/engineering-coordinator-continuation.test.ts
```

The integration test's backend is `FakeAgentExecutionBackend`. Never describe its results as live AI output. The process-kill evidence is historical and deterministic; do not rerun its fixed-path script.
