# Stage 4.11.7.3 — QA Recovery Authorization Report

## Result

Implemented and verified a signed, single-purpose authorization layer for decisions concerning the stranded Stage 4.11.7 QA execution. This layer prepares and verifies decisions and persists them only to a separately selected recovery database. It does not execute a recovery decision.

The retained workflow remains unchanged:

- Workflow: `devguard-engineering-workflow`
- Run: `engineering-acceptance-4-11-7-20261223053558-857a54f0`
- Revision: 12, status `running`
- QA step/agent: `qa-validation` / `qa-test-intelligence`
- QA execution: `8c6d4675-4968-4af2-91ae-c1b6b9020758`
- Original attempt: 1, status `running`, no parent execution
- Retained database schema: version 6

## Files created or modified

- `src/orchestration/retry-approval-signatures.ts` — adds a distinct QA-recovery trust scope and reusable canonical Ed25519 verification while retaining retry-approval scope separation.
- `scripts/retry-approval.ts` — updates the existing trust-management help for supported scopes.
- `docs/retry-approval-trust.md` — documents purpose-specific trust scopes and the current registry limitation.
- `src/orchestration/recovery-authorization.ts` — defines the exact-target payload, decision-specific evidence requirements, canonical form, retained-state snapshot, and signature verification.
- `src/orchestration/persistence/sqlite-recovery-authorization-store.ts` — adds isolated SQLite persistence, transactional signature verification/import and consumption, replay/conflict rejection, and append-only audit records.
- `scripts/recovery-authorization.ts` — provides explicit prepare, export, verify, import, and inspect operations. It accepts no private key and exposes no recovery-action operation.
- `tests/integration/orchestration/recovery-authorization.test.ts` — exercises authorization behavior with generated test keys and isolated real SQLite databases.
- `docs/qa-recovery-authorization.md` — documents the contract, trust requirements, persistence model, CLI, and limitations.
- `artifacts/stage-4.11.7.3/recovery-authorization-report.md` — this report.

No retained-database schema migration was needed. The recovery store has its own schema and is not an extension of the workflow database.

## Contract and verification

The signed schema-v1 payload is bound to the exact workflow ID and run ID, revision 12, QA execution, step, agent, original `running` status and attempt 1, plus a SHA-256 digest of the workflow definition/state, execution row, and ordered lifecycle-event history. It also contains the evidence assessment, selected decision, reason, fixed action scope, expiry, nonce, and approver identity reference.

Supported decisions are:

- `preserve_and_investigate` — investigation only; no workflow mutation.
- `mark_interrupted` — only after evidence references establish that QA stopped and completion is ruled out; any later status transition must use a supported orchestrator path.
- `authorize_qa_retry` — permission metadata for one QA attempt only, requiring an explicit duplicate-execution risk assessment and acceptance. It does not bypass `maxAttempts: 1`, create attempt 2, or invoke QA.

The verifier requires canonical payload bytes, an unexpired Ed25519 signature from an active key with the exact recovery scope, matching signer identity metadata, and a current retained-state snapshot matching the signed identifiers and evidence digest. The SQLite store uses `BEGIN IMMEDIATE`, unique authorization/nonce/signature constraints, a one-decision-per-execution constraint, conditional single-use consumption, and immutable authorization/audit triggers. Consumption re-verifies the signature and current snapshot in the transaction. It only records consumption; it does not change the retained workflow.

Tests cover correct and altered signatures, wrong identifiers/revision/agent/step, expired decisions, revoked and unknown keys, invalid signatures and signer references, retry-only-scope rejection, evidence requirements, replay and conflicting decisions, transaction rollback, restart persistence of approval and consumption, duplicate and concurrent consumption, and unchanged source-database bytes.

## Trust prerequisite and human identity

The existing production registry contains an active key scoped only to `devguard:human-retry-approvals`. Its recorded fingerprint verification reference is explicitly a self-check. It is not accepted for QA recovery decisions, and no recovery-scoped production key is present. Therefore production verification/import fails closed until an independently authorized recovery-scoped public key and approver authority are provisioned through the existing trust process.

An identity string in the payload is not authentication. Verification binds that reference to the trusted key record; real-world identity and the authority to approve must still be established out of band. No private key, credential, or approval identity was added to the repository.

## Verification results

- Build: `npm.cmd run build` — passed.
- Focused recovery and existing approval tests — 32 passed across 3 files.
- Full suite: `npm.cmd test` — 74 files passed; 931 passed, 3 skipped.
- Coverage: `npm.cmd run test:coverage` — 74 files passed; 931 passed, 3 skipped. Overall: 88.14% statements, 78.99% branches, 93.93% functions, 89.81% lines.
- Changed-file ESLint — passed with no findings.

## Isolation evidence

The retained database and WAL were hash-checked before implementation/testing and again after verification. Both hashes match:

| File | Before SHA-256 | After SHA-256 |
|---|---|---|
| `artifacts/stage-4.11.7/engineering-acceptance.sqlite` | `24f513548bd95de85c6b7382482ebac6f8653f6b9a03809fb49ed0296ea55eb0` | `24f513548bd95de85c6b7382482ebac6f8653f6b9a03809fb49ed0296ea55eb0` |
| `artifacts/stage-4.11.7/engineering-acceptance.sqlite-wal` | `bb7fe1527fb39b1f52adca7fdf351a274a52b7973305f8d7e3516d1ae831460e` | `bb7fe1527fb39b1f52adca7fdf351a274a52b7973305f8d7e3516d1ae831460e` |

A read-only check after the tests confirmed schema version 6, workflow revision 12/status `running`, and QA attempt 1/status `running`. The trust registry was not modified; its current SHA-256 is `60369924079e01d67ccd6307c67125b670d1c1d66c5da87dc4e04a3bbdfa6077`.

Tests used temporary fixture databases and generated test-only Ed25519 key pairs; test decisions were persisted and consumed only in those disposable databases. No production recovery request or database was created. No database migration or write was performed against the retained workflow database.

## Remaining risks

- Trust in the human approver still depends on independent, out-of-band identity and key-provisioning controls.
- The evidence digest protects the decision against changes already present at verification/consumption time; a future action executor must recheck the revision and digest immediately before acting.
- The recovery database and workflow database cannot participate in one cross-database atomic transaction. A future executor must design and test crash-safe action boundaries.
- A retry decision explicitly accepts possible duplicate backend work. The authorization layer does not establish whether the earlier QA backend completed.

## Exact human action required

1. Review the available QA/provider/process evidence and choose one specific supported decision. For `mark_interrupted`, provide external evidence that QA stopped and did not complete. For `authorize_qa_retry`, provide evidence references and explicitly accept the duplicate-execution risk.
2. Independently establish approver identity and authority, then provision an eligible Ed25519 key with the exact `devguard:qa-recovery-decisions` scope using the existing trust process. The current retry-only key cannot be used.
3. Prepare the payload from the current retained snapshot, review its canonical bytes and expiry, and have the authorized human sign those exact bytes externally.
4. Verify and import the signed decision into an explicitly chosen separate recovery database. This only records the authorization; any recovery action requires a later implementation and separate explicit authorization.

## Operations deliberately not performed

- No live QA, Developer, downstream agent, or model backend was invoked.
- No production request was prepared, and no production decision was signed, imported, or consumed. No production recovery database was created.
- No workflow status, revision, execution, event, retry limit, or approval state was changed.
- No production key was provisioned or revoked; no private key or secret was committed or stored. Test-only keys were generated in memory.
- No commit, push, merge, deployment, or SonarQube analysis was performed.

**Stage 4.11.7.3 stops here. No QA recovery is authorized or executed by this implementation.**
