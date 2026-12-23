# Stage 4.11.7.4.2 — Recovery Scope Correction and Verification

## Result

The authoritative recovery signer scope is `devguard:qa-recovery-decisions`, confirmed in executable code. The verifier and registry already enforced this scope; no implementation or CLI correction was necessary. Focused tests now explicitly protect the scope boundary and registry reload behavior. No production authorization or recovery action was performed.

## Authoritative contract and compatibility

- `src/orchestration/retry-approval-signatures.ts` defines `RECOVERY_DECISION_APPROVER_SCOPE` as `devguard:qa-recovery-decisions`. Both the trusted-key schema and provisioning-input schema accept only one member of the exact purpose-specific scope enum.
- `src/orchestration/recovery-authorization.ts` passes that constant as the required scope to signature verification. Verification returns the same scope in its audit metadata.
- `scripts/recovery-authorization.ts` prepares and exports canonical decision payloads without a caller-selectable signer scope. Verify and import use the verifier's fixed registry-scope requirement. The payload's decision-specific `actionScope` is distinct from the signer registry scope.
- `scripts/retry-approval.ts` documents the supported provisioning scopes, including `devguard:qa-recovery-decisions`; it does not list the unsupported alias.
- Current recovery documentation now explicitly distinguishes decision `actionScope` from signer registry scope and states that preparation/export cannot override the signer scope.
- The signed canonical payload format is unchanged. The signer scope is enforced by registry validation and signature verification, rather than supplied as a payload-controlled permission.

## Repository-wide scope audit

The audit searched the complete `devguard-ai` workspace for both `devguard:qa-recovery-approvals` and `devguard:qa-recovery-decisions`.

| Classification | Findings |
| --- | --- |
| Runtime implementation | The recovery scope constant, exact trusted-scope enum, key/provisioning schemas, and verifier all use `devguard:qa-recovery-decisions`. No active runtime occurrence accepts `devguard:qa-recovery-approvals`. |
| Test fixtures and assertions | The tests use the executable recovery scope for valid recovery keys. The unsupported alias appears only in a negative registry-validation case. Retry-only and recovery-only cross-purpose rejection are tested. |
| CLI/examples | The recovery CLI has no scope-selection option; its preparation and verification paths agree through the canonical payload builder and fixed verifier. The retry-approval provisioning help lists the supported recovery scope. |
| Current documentation | Supported scope references use `devguard:qa-recovery-decisions`. The recovery document names the unsupported alias only to state that it is rejected. |
| Historical reports | Five references to the unsupported alias in `artifacts/stage-4.11.7.4/recovery-key-provisioning-report.md` were intentionally preserved as historical evidence of the original request/mismatch. The report already explains that the alias is unsupported. The prior `artifacts/stage-4.11.7.3/recovery-authorization-report.md` reference to the correct scope was also preserved. |

No active implementation, CLI, fixture, or current supported-scope documentation occurrence required replacement. The prior historical report was not rewritten. The deliberate negative-test and explanatory documentation references to the unsupported alias are not accepted runtime values.

## Permission-separation test evidence

Focused deterministic tests use generated Ed25519 test keys and isolated temporary registry files/databases; no production private key is used.

1. A correctly recovery-scoped key verifies a signed decision, and the returned audit scope is exactly `devguard:qa-recovery-decisions`.
2. The unsupported `devguard:qa-recovery-approvals` registry scope is rejected.
3. A retry-only key is rejected for QA recovery.
4. A recovery-only key is rejected for Developer retry approval, including after registry reload.
5. A registry provisioning record with a missing scope is rejected.
6. Multi-valued scopes and unexpected extra scope fields are rejected under the existing strict single-scope schema.
7. Revoked recovery keys are rejected.
8. Invalid signatures are rejected.
9. A fingerprint identifying a different trusted key is rejected because the signature does not verify against that key.
10. Reloading the registry retains the recovery scope for valid recovery verification and does not broaden it to Developer retry authorization.

Existing tests also cover unknown keys, malformed fingerprints, canonical payload validation, signer identity binding, and scope mismatch rejection. No second authorization mechanism was introduced.

## Files changed

- `tests/integration/orchestration/recovery-authorization.test.ts` — assert the authoritative audit scope after registry reload; cover mismatched signer fingerprint.
- `tests/integration/orchestration/retry-approval-signatures.test.ts` — cover exact single-scope schema validation and recovery-scope separation after registry reload.
- `docs/qa-recovery-authorization.md` — clarify the distinction between decision action scope and fixed signer registry scope.
- `artifacts/stage-4.11.7.4.2/recovery-scope-correction-report.md` — this report.

The verifier, trusted-scope implementation, CLI implementation, retry-approval documentation, and historical reports were not changed because their active contracts already matched the authoritative scope.

## Verification results

| Verification | Result |
| --- | --- |
| Focused recovery and retry authorization tests | 2 files passed; 30 tests passed |
| TypeScript build (`npm run build`) | Passed |
| Full test suite (`npm test`) | 74 files passed; 934 passed, 3 skipped |
| Coverage suite (`npm run test:coverage`) | 74 files passed; 934 passed, 3 skipped |
| Coverage | 88.14% statements; 78.99% branches; 93.93% functions; 89.81% lines |
| Targeted ESLint on recovery/retry implementations, CLI, and related tests | Passed |
| SonarQube | Not run |

## Production and retained-state safeguards

- `config/trusted-approvers.json` SHA-256 remained `60369924079E01D67CCD6307C67125B670D1C1D66C5DA87DC4E04A3BBDFA6077`.
- The retained `artifacts/stage-4.11.7/engineering-acceptance.sqlite`, WAL, and SHM SHA-256 hashes were unchanged from the pre-verification baseline:
  - Database: `24F513548BD95DE85C6B7382482EBAC6F8653F6B9A03809FB49ED0296EA55EB0`
  - WAL: `BB7FE1527FB39B1F52ADCA7FDF351A274A52B7973305F8D7E3516D1AE831460E`
  - SHM: `9D43899E315FF446FF79F5FAD605D43577066871AC21D0444288580DDBD3D9EB`
- Workflow revision 12 and QA attempt 1 were not modified. Authorization tests used isolated temporary evidence and registry files.
- No production key was generated or provisioned; no decision was signed, approved, or imported; no recovery request was created; no QA or downstream agent was run.

## Remaining human prerequisites

Production recovery-key provisioning remains blocked. An authorized human must provide genuine authorization and identity evidence, independently verify the new public-key fingerprint through a separate trusted channel, and provision a distinct recovery-scoped public key using the existing trust process. The existing retry-scoped key is not eligible and must not be reused or expanded. Until those prerequisites are completed, production recovery authorization remains unavailable.
