# Functionality 2 — Testing evidence

## Inventory and Seasonal Availability

**Test dates:** 28 November 2026 (UTC)  
**Environment:** UWE Frenchay 2026 development cluster, Camunda 8.9; UWE csctcloud Linux terminal; Node.js v18.19.1 (reported for this session).  
**Implementation:** `inventory-worker.js`  
**Automated tests:** `inventory-worker.test.js`

## 1. Live process scenarios

The producer update tests were initiated through Camunda user tasks and processed by the external JavaScript worker. Order and seasonal messages were published using the worker's command-line interface. Observed results are taken from terminal output and the local inventory store (`node ./inventory-worker.js inspect`). The demonstration product was seeded locally and marked published; it was not published through a live Functionality 1 integration.

| ID | Scenario | Test input / action | Expected behaviour | Observed result | Status |
|---|---|---|---|---|---|
| L01 | Successful inventory update | P001; stock 50; 2026-11-01 to 2026-12-31 | Save stock and mark product available | Stock 50; AVAILABLE; catalogue AVAILABLE; version 2; ACCEPTED | Pass |
| L02 | Out of stock | P001; stock 0; same dates | Mark product unavailable | Stock 0; UNAVAILABLE; catalogue UNAVAILABLE; version 3; ACCEPTED | Pass |
| L03 | Replenishment | P001; stock 100; same dates | Restore availability | Stock 100; AVAILABLE; catalogue AVAILABLE; version 4; ACCEPTED | Pass |
| L04 | Out of season | P001; stock 3; 2026-11-01 to 2026-11-03 | Positive stock remains unavailable outside season | Stock 3; UNAVAILABLE; catalogue UNAVAILABLE; version 5; ACCEPTED | Pass |
| L05 | Invalid seasonal dates | Submit reversed start/end dates for P001 | Reject update and preserve stored product | REJECTED audit entry: stock must be non-negative integer and season dates valid and ordered; stock 3 and version 5 unchanged | Pass — rejection verified |
| L06 | Unknown product | P999; stock 50; valid seasonal dates | Reject unknown product; do not create a record | REJECTED audit entry: product not found or not published; no P999 record; P001 unchanged | Pass — unknown product |
| L07 | Order stock deduction | Restore P001 to stock 50 (version 6); publish ORDER-001 for 3 units | Deduct 3 units and save result | Stock 47; AVAILABLE; version 7; ACCEPTED; saved ORDER-001 result | Pass |
| L08 | Duplicate order message | Repeat identical ORDER-001 command | Do not deduct stock twice | Camunda reported message already buffered; stock 47 and version 7 unchanged | Pass — message-level deduplication |
| L09 | Notification failure and recovery | P001; stock 5; 2026-11-13 to 2027-01-21; test mode enabled; Boolean simulateNotificationFailure=true added to the intended process instance | Save inventory, queue failed notification and recover | Version 10 saved; NOTIFICATION_QUEUED then SIMULATED_NOTIFICATION_DELIVERED; delivered=true; retry-service attemptsMade=1 | Pass — simulated recovery |
| L10 | Manual seasonal recheck | Publish SEASON-001 for P001 | Recalculate availability without changing stock | Stock 5; AVAILABLE; catalogue AVAILABLE; version 11; ACCEPTED | Pass — message-triggered recheck |

### Selected audit evidence (UTC)

| Timestamp | Scenario | Recorded event |
|---|---|---|
| 2026-11-29 23:29:55.142 | L01 | SAVED, version 2 |
| 2026-11-29 23:34:58.671 | L02 | SAVED, version 3 |
| 2026-11-29 23:39:04.872 | L03 | SAVED, version 4 |
| 2026-11-29 23:41:14.957 | L04 | SAVED, version 5 |
| 2026-11-29 23:42:49.801 | L05 | REJECTED, invalid stock/date validation |
| 2026-11-29 23:44:08.672 | L06 | REJECTED, product not found or not published |
| 2026-11-29 23:48:51.489 | L07 | SAVED, version 7 |
| 2026-11-30 00:06:29.593 | L09 | SAVED, version 10 |
| 2026-11-30 00:06:30.060 | L09 | NOTIFICATION_QUEUED |
| 2026-11-30 00:06:30.148 | L09 | SIMULATED_NOTIFICATION_DELIVERED |
| 2026-11-30 00:09:45.333 | L10 | SAVED, version 11 |

L08 did not create a second save event. Two earlier attempts to activate notification failure simulation completed as ordinary successful updates (versions 8 and 9), rather than exercising the retry path. The final test succeeded after adding the Boolean variable in Operate before restarting the worker.

## 2. Local automated tests

Run from the Functionality 2 folder:

```bash
node --test ./inventory-worker.test.js
```

| ID | Test name (as printed by Node.js) | Result |
|---|---|---|
| A01 | 22 handlers | Pass |
| A02 | date validity | Pass |
| A03 | season inclusive and zero stock | Pass |
| A04 | seed and publication | Pass |
| A05 | producer update persists | Pass |
| A06 | duplicate request returns prior result | Pass |
| A07 | same ID different payload rejected | Pass |
| A08 | invalid stock rejected | Pass |
| A09 | order decrease | Pass |
| A10 | insufficient stock rejected | Pass |
| A11 | conflicting stale update throws BPMN error | Pass |
| A12 | read failure throws BPMN error | Pass |
| A13 | catalogue reflects current stock status | Pass |
| A14 | seasonal scan selects changed availability | Pass |
| A15 | notification queue and recovery | Pass |
| A16 | notification retries and manual follow-up | Pass |

Recorded summary:

```text
ℹ tests 16
ℹ suites 0
ℹ pass 16
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1280.477639
```

## 3. Scope and outstanding verification

- Live testing demonstrates the selected scenarios; it does not establish that every BPMN path or all 22 handlers were exercised against Camunda. The local handler-coverage test is distinct from live execution.
- The duplicate order was intercepted at message level; worker-level duplicate handling and conflicting payloads passed local automated tests but were not independently demonstrated through the live duplicate branch.
- The seasonal recheck was triggered manually. The automatic scheduler's revised 24-hour interval and its end-to-end behaviour remain to be verified separately. Earlier one-minute scheduling produced a backlog; obsolete active instances were cleared.
- The rejection audit entries and unchanged inventory are verified; completion of the producer correction user-task path is not established by the supplied logs.
- Catalogue updates, notification delivery and customer order initiation use local/simulated services. The test does not demonstrate integration with real external services or a shared Functionality 1 product store.
- The JSON inventory store is local; distributed concurrency and multi-worker persistence are not established by local conflict tests.
- Job-type isolation on the shared university cluster remains to be confirmed. Unrelated or unverified earlier requests have deliberately been excluded from this evidence. Avoid running a worker against the shared cluster until the relevant job types and message names are isolated or authorised for the group.
- Keep API credentials and raw runtime inventory files out of version control. Preserve only reviewed, group-owned test evidence.

## 4. Evidence and authorship note

This evidence summary was prepared with AI assistance from the student's supplied terminal outputs and observed test results. It is not an independent test run or a substitute for the original Camunda execution history. Review the summary and acknowledge any AI-assisted development and documentation in accordance with module guidance before submission.
