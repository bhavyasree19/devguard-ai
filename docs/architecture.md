# DEVGUARD AI Architecture

## Scope and evidence labels

DEVGUARD is a TypeScript workflow-orchestration platform. The following terms are used deliberately:

- **Implemented:** source code exists and participates in the repository design.
- **Unit-tested:** component behavior is tested with controlled dependencies.
- **Integration-tested:** components are exercised together, usually with temporary SQLite and deterministic fixtures.
- **Live-model validated:** a recorded run called a model/provider. This does not imply correctness or broad reliability.
- **Submission-demo verified:** the deterministic isolated integration path documented in [demo-script.md](./demo-script.md).

The deterministic demo proves orchestration and persistence. It is not a live-model acceptance run. The evidence index links to reports and lists what each one does not establish.

## System overview

A workflow run combines a validated workflow definition, a registered agent catalog, and a configured map of execution backends. The engineering coordinator asks the state machine/orchestrator for the next eligible step, the adapter executes that step through its assigned backend, and the SQLite transaction coordinator persists the workflow, execution, and event transitions. A restart can reconstruct persisted state and conservatively reconcile only outcomes already established in storage. Human approval gates remain explicit.

## Components

### Workflow definition and state machine

[`engineering-workflow.ts`](../src/orchestration/engineering-workflow.ts) defines eleven sequential steps using ten stable agent IDs. Dependencies determine eligibility. The product and architecture stages precede manager planning; development is followed by QA, security, performance, code review, release, recovery documentation, and the final manager report.

[`workflow-state-machine.ts`](../src/orchestration/workflow-state-machine.ts) validates transitions, completion, dependencies, attempt history, and workflow lifecycle. The state machine does not itself call agents.

### Agent registry

[`agent-definitions.ts`](../src/orchestration/agent-definitions.ts) defines and registers ten specialist agents. Stable IDs and schemas separate workflow contracts from provider backends. A direct runtime registration check returned ten IDs; stage-specific tests also cover the registration helpers.

### Engineering coordinator

[`engineering-coordinator.ts`](../src/orchestration/engineering-coordinator.ts) sequences ready steps, supplies the configured backend for each agent, handles approval boundaries, supports continuation/retry paths, reconstructs state, and finalizes eligible workflows. It is not a general-purpose dashboard or standalone HTTP service.

### Execution manager, orchestrator, and adapter

[`agent-execution-manager.ts`](../src/orchestration/agent-execution-manager.ts) manages execution records and enforces execution lifecycle transitions over an injectable store. [`workflow-execution-orchestrator.ts`](../src/orchestration/workflow-execution-orchestrator.ts) validates workflow-step operations and coordinates state, execution, and lifecycle events. [`agent-execution-adapter.ts`](../src/orchestration/agent-execution-adapter.ts) owns the backend boundary:

1. The orchestrator persists a running execution and `step.started` event.
2. The adapter invokes the configured backend after the transaction commits.
3. It persists the typed success or failure result in a subsequent transaction.
4. An exception or interruption without a persisted terminal result remains ambiguous; it is not converted into success or an automatic retry.

The coordinator selects the backend using the step's registered agent ID. A backend is an integration point, not evidence that the corresponding provider was used in a particular acceptance run.

### Provider and quality integrations

[`omega-agent-execution-backend.ts`](../src/orchestration/execution/omega-agent-execution-backend.ts) uses Omega's `agent()`/`runAgent()` APIs and pins model calls to a local Ollama provider. The backend rejects a non-loopback base URL and defaults to `qwen2.5-coder:7b`. Unit tests validate provider pinning and result handling. Historical stage reports include local-model runs, but no complete successful live ten-agent run is established.

[`tirion-coding-backend.ts`](../src/orchestration/execution/tirion-coding-backend.ts) runs Tirion as a governed subprocess in a linked worktree. It restricts the provider profile to Ollama, denies edit tools by default, uses workspace access and fail-on-ask permission mode, and does not enable network access. The integration tests use an injected subprocess boundary; they do not prove a live Tirion coding run for this submission.

### Structured code changes

[`structured-edit-coding-backend.ts`](../src/orchestration/execution/structured-edit-coding-backend.ts) asks the model for exact old/new text replacements without tools or file-system access. DEVGUARD builds the unified diff, validates the requested paths and change, then delegates to the shared [`PatchExecutor`](../src/orchestration/execution/patch-executor.ts).

The executor independently checks candidate-worktree identity, branch, approved paths, protected paths, patch validity, baseline/after Git status, and actual changed files before returning success. It invokes Git with a fixed argument list, not a shell command string. These controls are implemented and covered by tests. A code-change test or model proposal does not authorize changes to the retained Stage 4.11.7 state.

### SQLite persistence and lineage

[`schema.sql`](../src/orchestration/persistence/schema.sql) defines workflow runs, ordered lifecycle events, checkpoints, agent executions, approvals, retry overrides, and approval audit records. SQLite stores retain revision numbers and execution ancestry. The transaction coordinator keeps related workflow/execution transitions atomic and checks expected revisions/event sequences.

An execution records its workflow run, step, agent, correlation ID, attempt number, retry flag, status, timestamps, and optional `parent_execution_id`. A retry can therefore be traced to its parent execution; the schema constrains retries to have a parent and to use a later attempt. Workflow revisions and ordered event sequences provide separate concurrency/history checks. The code uses Node's built-in `node:sqlite` API; the stores and transaction coordinator are not an external database service.

The isolated continuation test closes and reopens the database across workflow stages and verifies that completed steps are not replayed. This is integration evidence for a deterministic fixture, not evidence that the ambiguous retained QA result can be recovered.

### Workflow and execution lifecycle

The workflow state machine checks allowed lifecycle and step transitions, dependency completion, single-running-step constraints, timestamps, attempt history, and completion conditions. Workflow run statuses are `pending`, `running`, `awaiting_approval`, `completed`, `failed`, and `cancelled`; step statuses are `pending`, `running`, `completed`, `failed`, `cancelled`, and `skipped`. Agent execution records have their own `pending`, `running`, `succeeded`, `failed`, and `cancelled` statuses. A successful agent execution and a completed workflow step are related but distinct persisted facts.

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> running
  running --> awaiting_approval
  awaiting_approval --> running
  running --> completed
  running --> failed
  running --> cancelled
```

The diagram summarizes the normal run lifecycle, not every allowed edge or a guarantee of automatic recovery. Dependencies make a step eligible only after its prerequisites complete. Planning approval and retry approval are explicit persisted gates; the coordinator does not infer a human decision.

### Approvals

Planning approvals are stored separately and gate the configured workflow step. Signed retry overrides are purpose-scoped, audited, and consumed through the existing guarded path. QA attempt 1 in the retained workflow has no authorized retry. Recovery-key provisioning is a separate human-gated process; this documentation does not provision keys, create approvals, or authorize recovery.

### Recovery reconciliation

[`recovery-reconciler.ts`](../src/orchestration/recovery-reconciler.ts) supports read-only inspection and narrowly bounded repair when persisted execution state already establishes a terminal result that can safely reconcile a workflow step. It does **not** retry or restart agents, and it leaves a matching `running` workflow step/execution unchanged because liveness and backend outcome cannot be inferred from SQLite alone.

The prior process-kill demonstration uses a deterministic backend that never returns. It verifies that a real child process can be killed and the reopened SQLite state remains running without inferred success or automatic retry. It is not a live-model crash demonstration.

### QA, security, CI/CD, Sonar, and reporting

- QA's [`qa-test-runner.ts`](../src/tools/test-runner/qa-test-runner.ts) executes repository-derived approved test IDs rather than model-provided shell commands.
- Security analysis includes read-only static checks and evidence-backed findings; it is not a substitute for a complete external security audit.
- The CI/CD release backend runs a fixed allowlist of npm build/test/optional coverage commands, then records actual results.
- [`sonar-analysis-runner.ts`](../src/tools/sonar/sonar-analysis-runner.ts) composes scanner execution, Compute Engine completion polling, and retrieval of the quality-gate result. Mocked integration tests cover evidence outcomes. **No SonarQube quality gate has been obtained for this submission.**
- Execution and workflow events form the evidence base for reports. A report should distinguish facts, model claims, tests, and unverified assumptions.

## Normal engineering workflow

```mermaid
sequenceDiagram
  actor User
  participant C as Engineering Coordinator
  participant S as State Machine / Orchestrator
  participant DB as SQLite Transaction Coordinator
  participant A as Execution Adapter
  participant B as Configured Backend
  User->>C: Create or continue workflow
  C->>S: Select dependency-ready step
  S->>DB: Persist running execution + step.started
  DB-->>S: Commit revision and event sequence
  S-->>A: Start backend outside transaction
  A->>B: Execute with workflow/step/execution identity
  B-->>A: Typed success, failure, or ambiguous abort
  A->>S: Persist verified terminal result
  S->>DB: Commit execution + state + lifecycle event
  C->>S: Select next ready step or stop at gate
  S-->>User: Status, next step, or blocked reason
```

## Restart and recovery behavior

```mermaid
sequenceDiagram
  participant P as Previous Process
  participant DB as SQLite
  participant N as New Process
  participant R as Recovery Reconciler
  participant H as Human Operator
  P->>DB: Persist step.started + execution running
  P--xDB: Process exits before terminal result persists
  N->>DB: Reopen and reconstruct workflow
  N->>R: Inspect/reconcile persisted state
  R->>DB: Read workflow and execution records
  alt Matching terminal result is already persisted
    R->>DB: Safely reconcile workflow transition
    R-->>N: Reconciled; no backend replay
  else Execution remains running or ambiguous
    R-->>N: Unchanged / resumable; no retry
    N-->>H: Require authoritative evidence and human decision
  end
```

## Validation boundaries

| Component | Evidence level | Boundary |
|---|---|---|
| Registry, schemas, state machine, execution manager | Unit-tested | Does not establish live agent quality. |
| SQLite stores, coordinator, adapter | Integration-tested | Deterministic test backends and temporary databases. |
| Eleven-step continuation | Integration-tested | Fake backend; not a live-model acceptance. |
| Omega/Ollama | Implemented and unit-tested; historical model runs exist | No full successful live ten-agent run. |
| Tirion | Implemented and integration-tested with injected process | No live Tirion run established for this submission. |
| Recovery | Restart tests and prior deterministic process kill | Does not resolve the retained unknown QA attempt. |
| SonarQube | Scanner and quality-gate integration tested with mocks | No authorized submission gate result. |
| Dashboard | Not present | No dashboard functionality is claimed. |

## Current limitations

- The demo's test backend is deterministic. It proves orchestration and persistence paths, not agent reasoning or external-provider success.
- No full live-model ten-agent acceptance, submission SonarQube quality gate, or six-hour autonomous run is evidenced.
- The Stage 4.11.7 QA execution remains at a recorded `running` state with an unknown backend outcome. Recovery documentation and tests do not resolve that run.
- Production recovery-key provisioning remains blocked on genuine human authorization and independent fingerprint verification.
- The root entry point prints a bootstrap banner; this repository does not currently provide a user-facing dashboard.
