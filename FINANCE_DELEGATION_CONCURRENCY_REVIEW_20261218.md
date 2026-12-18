# Finance approval delegation — concurrency review (staging, 2026-12-18)

## Verified finding and staging correction
The original single-statement permission check used an EXISTS subquery alongside FOR SHARE OF users/accounts. A real PostgreSQL two-session revoke-first test reproduced stale permission authorisation after a competing revocation committed.

The staging correction in server/financeOwner.js splits the check into two SQL statements: first lock and validate the Hub-linked identity/account; then query and lock the finance.adjustment.approve permission row using a fresh READ COMMITTED statement snapshot. Revocation takes the target user's FOR UPDATE lock before deleting the permission, so a revoke-first approval waits and then sees the revoked state.

## Executed evidence
- tests/finance-revoke-first.postgres.mjs: PASS, revoke-first denies waiting approval (ADJUSTMENT_APPROVER_FORBIDDEN).
- tests/finance-delegation-real-sql.postgres.mjs: PASS, delegated approval; committed revoke denies; approval-first completes before revoke and subsequent approval denies.
- tests/finance-delegation-audit.postgres.mjs: PASS, persisted grant/revoke audit and atomic rollback on injected audit insert failure.
- Six-file finance unit/regression suite: 23/23 PASS.
- Additional invoice, payment currency, receipts, signed FFPRO finance gateway and payment-view compatibility suite: 15/15 PASS.
- All database-backed tests above ran on disposable, loopback-only PostgreSQL, not production.

## Remaining release blockers
1. Authenticated two-user Hub proposer/approver acceptance against the exact candidate (not mock-only).
2. Concurrent grant/revoke/approval and tenant/account suspension/role-change coverage beyond tested cases.
3. Confirm there is no unreviewed delegation or local Admin privilege escalation route.
4. Independent source review, migration approval, release image build/provenance and full rollback evidence.
5. The staging fix is uncommitted, unpublished and NOT present in the running Tiquet image sha256:da6bb0efe8da1e1d49347851b5823dd97b0f3c318bbe06bf6f5ac53a87e260a6 (revision 0aebc658ab99550475664ed50749a9931d3fac9f).

## Decision
Staging concurrency defect reproduced and corrected with verified real PostgreSQL regression tests. Production release remains NO-GO; no production write or deployment authorised by this evidence.
