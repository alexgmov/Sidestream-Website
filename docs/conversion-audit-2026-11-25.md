# Conversion audit: November 25, 2026

## Verified findings

Read-only checks used the deployed Website API and its existing production
database and telemetry credentials on the Linux host. Stripe was queried through
its read-only Checkout Sessions list. Credentials, customer identities, raw
payloads, and provider session identifiers were not included in this report.

The comparison windows end exclusively at `2026-11-25T00:00:00Z`. The 30-day
window starts October 26; the 14-day window starts November 11. These are UTC
windows, not local calendar dates.

| Evidence | 30 days | 14 days |
| --- | ---: | ---: |
| Stripe Checkout Sessions created | 93 | 38 |
| Those sessions reported complete and paid when inspected | 3 | 0 |
| Website Checkout intents created | 108 | 44 |

Sessions and intents are different units. These counts include repeat attempts
and may include owner QA; they are not unique prospective customers. Payment
status was inspected on November 25, not reconstructed as of midnight. All three
paid sessions were USD $19.99 payment sessions in the earlier part of the 30-day
window. In the 14-day window, 37 sessions were USD $34.99 one-time and one was
USD $9.99 monthly. There were no recorded intent errors in either window.

The November 24 release changed new offers to $24.99 one-time and $7.99/month.
This audit does not establish a conversion result for those new prices, or prove
that price caused abandonment. The public website version and Linux `/healthz`
both reported `0b656ceff05408d362a9b0fe760a28ffc054d843` before local changes.

The Customer 360 funnel cannot currently rank installation, first-download, and
retention losses. Its production usage checkpoint is
`2026-08-02T09:51:56.392Z`; all 2,699 daily buckets end on August 2. The scheduled
sync started at `2026-11-25T05:27:33.479Z`, but `last_sync_completed_at` is null.
November 24 and 25 service logs each contain a failed usage-sync result.

This is missing reporting data, not evidence of zero product use. Raw production
telemetry was fresh during the audit. On November 24 UTC, 430 distinct
installation hashes emitted `session_started` events. Those installations are
not a new-install cohort and are not necessarily distinct people. The funnel's
81 recent profiles, zero opens, and zero downloads must not be presented as a
valid conversion funnel while this gap remains.

```mermaid
flowchart LR
  T[Fresh raw telemetry] --> S[Usage sync]
  S -->|Stalled at August 2| F[Incomplete customer funnel]
  P[Stripe session records] --> C[38 recent sessions, zero paid]
  F --> R[Recover usage before ranking the full journey]
  C --> R
```

## Narrow source correction

`readSourceUpperHighWater` selected a microsecond-preserving formatted timestamp
as `received_at`, then ordered by that output alias. PostgreSQL consequently
sorted formatted text across telemetry history instead of using timestamp index
order. A read-only production reproduction timed out after 15 seconds.
Qualifying the two ordering columns with the source table alias used the
existing receive-time index and returned in 2 ms. Output precision, tie-breaking,
namespace filters, and checkpoint semantics are unchanged.

The focused PostgreSQL regression checks the real query plan and fails on the
old implementation. It passes after the fix, alongside the existing tests for
idempotency, crash recovery, equal timestamps, overlap, UTC windows, terminal
precedence, privacy, and read-only telemetry access. Pure usage and replay
operator tests also pass.

## Remaining recovery work

The next aggregate query also times out independently of the timestamp bug.
Production has roughly 25.7 million telemetry rows. Its original batch plan
scans the full source table; the first stalled 250-event batch touches 120
installations. The disposable fixture has an `(install_id_hash, occurred_at)`
index that production does not have. A redundant installation-array predicate
changed the plan to the existing installation/receive-time index but still
timed out. Disabling JIT within a diagnostic read-only transaction did not
resolve it. None of these experimental predicates or settings was applied to
the product source or persisted in production.

Recovery therefore needs a broader, separately reviewed implementation:

1. Qualify an indexed, bounded aggregate read with identical cross-day terminal
   matching and output. Inspect the telemetry schema owner before adding an
   index; website database migrations must not be pointed at telemetry.
2. Add a realistic regression for that access pattern and verify equivalent
   results, late-arrival handling, cancellation/import precedence, and exact
   checkpoint continuation.
3. Prepare a rollback and bounded recovery plan. Use the existing guarded sync
   and replay operators with attested source/target fingerprints and protected
   checkpoints. Do not skip the missing interval or substitute zero for unknown.
4. Publish source through synchronized `main:main`, update the Linux Website API
   from that pushed commit, and verify both deployed SHAs and route behavior.
5. Recover usage, verify fresh completion, and rerun the original 30/14-day
   funnel comparison before choosing a further conversion change.

The material risks are sustained database IO, index-build disk use, lengthy
replay, and incorrect historical aggregation if time boundaries are changed.
This work should precede decisions based on first-download or retention rates.
The audit performed no production writes, replay, schema change, service restart,
deployment, pricing change, or customer outreach. The narrow timestamp fix alone
is not evidence that reporting has recovered or conversion has improved.
