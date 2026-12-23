# Stage 4.11.7.4 — Recovery Key Provisioning Report

## Result

**BLOCKED — RECOVERY TRUST PROVISIONING PENDING**

No production recovery key was generated or provisioned. The supplied context contains no authorized approver evidence, authorization reference, newly generated public key, independent fingerprint verification, or verification record. In addition, the requested key scope, `devguard:qa-recovery-approvals`, is not supported by the current trust implementation. The recovery verifier currently requires `devguard:qa-recovery-decisions`.

The production trust registry was not modified. No recovery request or decision was created, signed, imported, or executed.

## Files inspected

- `src/orchestration/retry-approval-signatures.ts`
- `scripts/retry-approval.ts`
- `config/trusted-approvers.json`
- `docs/retry-approval-trust.md`
- `src/orchestration/recovery-authorization.ts`
- `docs/qa-recovery-authorization.md`
- `tests/integration/orchestration/retry-approval-signatures.test.ts`
- `tests/integration/orchestration/recovery-authorization.test.ts`
- `artifacts/stage-4.11.7.3/recovery-authorization-report.md`
- `package.json`
- `vitest.config.mts`

## Files changed

- `tests/integration/orchestration/retry-approval-signatures.test.ts` — added deterministic checks that a recovery-scoped key cannot sign Developer retry approval and that private-key PEM is rejected as a trusted-key candidate.
- `artifacts/stage-4.11.7.4/recovery-key-provisioning-report.md` — this report.

No production implementation, retained workflow data, or production trust data was changed.

## Trust and scope inspection

The trust registry supports purpose-specific Ed25519 keys, exact-scope verification, and fail-closed validation of key fingerprints and audit metadata. Registry updates use an exclusive lock and validated temporary file followed by atomic rename. Registry-backed verification reloads and validates the registry when looking up a signer, so revocations and scope changes are observed by subsequent verification.

The current registry contains one active key scoped only to `devguard:human-retry-approvals` and no recovery-scoped key. Its recorded authorization is self-referential, and its fingerprint-verification reference describes a self-check; neither is independent authorization evidence. The retry key remains unchanged and is ineligible for recovery.

The implemented recovery scope is exactly `devguard:qa-recovery-decisions`. `devguard:qa-recovery-approvals` is absent from the trusted-scope enum and from the recovery verifier's required scope. Therefore, a key provisioned with the requested `approvals` scope cannot currently be provisioned by this schema or used by the Stage 4.11.7.3 recovery verifier. The mismatch must be resolved by the responsible human/security owner before provisioning; this task did not alter the existing authorization contract.

## Human prerequisites still required

Supply and independently establish all of the following before any production registry update:

1. An authorized recovery approver whose identity and authority are established out of band; a self-supplied identity string is insufficient.
2. A durable, explicit authorization reference for provisioning this dedicated recovery key.
3. A newly generated Ed25519 public key, with the private key held securely outside the repository and artifacts directory.
4. The calculated SPKI-SHA256 fingerprint for that public key.
5. Independent fingerprint verification through a separate trusted channel, including the method, durable evidence reference, and verification timestamp. The key generator or same unverified process cannot serve as the independent verifier.
6. A real provisioning timestamp and auditable provisioning record.
7. Confirmation/resolution of the scope mismatch: requested `devguard:qa-recovery-approvals` versus currently enforced `devguard:qa-recovery-decisions`.

The authorization reference, key, fingerprint, independent evidence, verification timestamp, and provisioning timestamp were not supplied. No values have been invented.

## Key and private-material status

- Recovery key generated: **No**.
- Recovery public-key fingerprint: **Not available**.
- Recovery scope requested: `devguard:qa-recovery-approvals`.
- Scope currently accepted by recovery verifier: `devguard:qa-recovery-decisions`.
- Private-key protection method: **Not applicable; no key was generated.**
- Human authorization reference: **Not supplied.**
- Independent fingerprint verification evidence/reference/timestamp: **Not supplied.**
- Provisioning timestamp and verification record: **Not applicable; provisioning did not occur.**

Test-only Ed25519 pairs are generated in memory by the isolated test suite. A repository scan found no private-key material; its only private-key marker match was a security test fixture containing placeholder text and a detection pattern, not a usable key.

## Registry and retained-workflow status

The registry had one active retry-only key and zero recovery-scoped keys before inspection and has the same status afterward. Registry SHA-256 before and after: `60369924079e01d67ccd6307c67125b670d1c1d66c5da87dc4e04a3bbdfa6077`.

The retained workflow database and WAL were hash-checked before and after validation:

| File | SHA-256 before | SHA-256 after |
| --- | --- | --- |
| `artifacts/stage-4.11.7/engineering-acceptance.sqlite` | `24f513548bd95de85c6b7382482ebac6f8653f6b9a03809fb49ed0296ea55eb0` | `24f513548bd95de85c6b7382482ebac6f8653f6b9a03809fb49ed0296ea55eb0` |
| `artifacts/stage-4.11.7/engineering-acceptance.sqlite-wal` | `bb7fe1527fb39b1f52adca7fdf351a274a52b7973305f8d7e3516d1ae831460e` | `bb7fe1527fb39b1f52adca7fdf351a274a52b7973305f8d7e3516d1ae831460e` |

No database write was performed. The supplied state remains workflow revision 12/status `running`, QA attempt 1/status `running`, with backend outcome unknown. No production recovery request was created, and no QA/downstream execution or recovery action was performed.

## Security test results

Latest focused run:

`npm.cmd test -- tests/integration/orchestration/retry-approval-signatures.test.ts tests/integration/orchestration/recovery-authorization.test.ts tests/integration/orchestration/sqlite-approval-store.test.ts`

Result: **3 test files passed; 33 tests passed.**

Covered by the existing and added isolated tests:

- Valid signature from the implemented recovery scope (`devguard:qa-recovery-decisions`).
- Retry-only key rejected for recovery authorization.
- Recovery-scoped key rejected for Developer retry approval (added).
- Wrong/unsupported scope, unknown key, revoked key, invalid fingerprint, missing authorization reference, and missing independent-verification metadata.
- Atomic registry update, reload/validation, and revocation behavior using temporary test registries.
- Private-key PEM rejected as a trusted public-key candidate (added); no production private key was generated or stored.

The tests do not establish support for `devguard:qa-recovery-approvals`; that scope is not part of the current production contract.

## Build, tests, coverage, and lint

- TypeScript build — `npm.cmd run build`: **passed**.
- Focused trust/recovery tests — command above: **33 passed**.
- Full suite — `npm.cmd test`: **74 files passed; 932 passed, 3 skipped**.
- Coverage — `npm.cmd run test:coverage`: **74 files passed; 932 passed, 3 skipped**. Coverage: **88.14% statements, 78.99% branches, 93.93% functions, 89.81% lines**.
- Targeted ESLint on the changed test and related trust/recovery files: **passed**.
- Repository lint — `npm.cmd run lint`: **failed on 44 existing errors and 1 warning in unrelated files**; no lint errors were reported for the changed test.

## Operations deliberately not performed

- No change to `config/trusted-approvers.json`; no key was provisioned or revoked.
- No modification to workflow revision 12, QA attempt 1, the retained database, or its WAL.
- No production recovery request, signature, authorization, import, or execution.
- No invocation of Omega, Tirion, Ollama, Qwen, QA, or downstream agents.
- No commit, push, merge, or deployment.
