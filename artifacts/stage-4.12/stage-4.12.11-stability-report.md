# DEVGUARD AI — Stage 4.12.11 Stability Report

## Outcome

The Stage 4.12 full-suite regression was repaired. The final JSON Vitest report records 184 passing suites, 0 failing suites, 937 passing tests, 0 failing tests, and 3 skipped tests.

## Original ten failures

The original run reported 10 failed test assertions across the SQLite and migration suites:

1. Orchestration transaction coordinator fresh database expected schema version 6.
   - Root cause: stale test expectation after the intended schema contract became version 7.
2. SQLite store fresh database expected schema version 6.
   - Root cause: stale test expectation.
3. Complete v1 migration reached compatibility validation with Stage 4.12 tables unexpectedly present.
   - Root cause: `downgradeToVersion1` removed pre-v7 tables but did not remove Stage 4.12 tables inherited from a schema-v7 database.
4. v2 execution migration reached compatibility validation with Stage 4.12 tables unexpectedly present.
   - Root cause: `downgradeToVersion2` omitted Stage 4.12 table cleanup.
5. Complete v3 migration through v6 reached compatibility validation with Stage 4.12 tables unexpectedly present.
   - Root cause: `downgradeToVersion3` omitted Stage 4.12 table cleanup.
6. v4 migration through v6 reached compatibility validation with Stage 4.12 tables unexpectedly present.
   - Root cause: `downgradeToVersion4` omitted Stage 4.12 table cleanup.
7. v5 migration to v6 reached compatibility validation with Stage 4.12 tables unexpectedly present.
   - Root cause: `downgradeToVersion5` omitted Stage 4.12 table cleanup.
8. Concurrent initializer test saw Stage 4.12 tables on a v1-compatible database.
   - Root cause: same downgrade-fixture defect plus stale schema-version assumptions.
9. Unsupported schema-version test still used schema version 7 as the unsupported value.
   - Root cause: 7 is now supported. The test now uses 8 and verifies that 8 remains unchanged.
10. Compiled/isolated-runtime migration test encountered Stage 4.12 tables during older migration validation.
   - Root cause: isolated runtime fixture inherited a schema-v7 database while the fixture claimed an older version; Stage 4.12 table cleanup was missing.

Several reported cleanup `EPERM` messages were secondary cleanup symptoms triggered by assertion failures or open database handles, not separate migration defects.

## Root-cause groups

- Stale schema-version expectations: fresh database and supported-version assertions.
- Migration fixture corruption: older-version downgrade helpers did not remove additive Stage 4.12 tables.
- Unsupported-version expectation: schema 7 became supported; 8 is the current unsupported value.
- Initial migration validator: already correctly expected version 7 Stage 4.12 tables once fixtures represented real older versions.

## Files modified

- `src/orchestration/stage-4-12.ts`
- `src/api/devguard-server.ts`
- `tests/integration/orchestration/sqlite-store.test.ts`
- `tests/integration/orchestration/orchestration-transaction-coordinator.test.ts`
- `tests/integration/orchestration/sqlite-execution-store.test.ts`

No migration history files or retained databases were changed.

## Migration behavior

- Fresh databases initialize at schema version 7.
- Version 6 databases execute `6-to-7.sql` and then become version 7.
- Version 7 databases are not re-run.
- Older version 1-6 databases retain the existing migration chain and preserve workflow lineage.
- Migration 7 creates:
  - `simulation_runs`
  - `simulation_candidates`
  - `candidate_validation_results`
  - `human_selection_approvals`
  - `debate_sessions`
- Schema compatibility now recognizes the Stage 4.12 tables exactly at version 7.
- Unsupported version 8 is rejected without changing database tables or version.

## Tests repaired or added

- Added explicit schema 6 to 7 migration coverage.
- Verified Stage 4.12 table availability after migration.
- Verified workflow data preservation.
- Verified foreign-key health after migration.
- Verified reopening a migrated database remains idempotent.
- Repaired downgrade fixtures to remove Stage 4.12 tables for versions 1-6.
- Updated fresh and migrated database expectations to version 7.
- Updated unsupported-version expectations to version 8.
- Preserved Stage 4.12 API and debate restart coverage.

## Final verification

- TypeScript build: passed.
- Focused SQLite migration suites: 102 passed.
- Focused Stage 4.12 API tests: 2 passed.
- Full Vitest suite: 937 passed, 0 failed, 3 skipped.
- Targeted ESLint: clean.
- `git diff --check`: passed.

## Remaining limitations

- Genuine model-generated candidate comparison remains unavailable.
- Equivalent real build, test, security, coverage and benchmark candidate execution is incomplete.
- Candidate worktree isolation exists but was not used as a genuine multi-candidate API flow.
- Historical Stage 4.11.7 database, WAL, SHM and unresolved QA execution were not modified.
