# Functionality 2 - Testing Evidence

## Inventory and Seasonal Availability

| Test information | Details |
| --- | --- |
| Test dates | 29–30 November 2026 (UTC) |
| Camunda environment | UWE Frenchay 2026 development cluster (Camunda 8.9) |
| Development environment | UWE csctcloud, Linux, Node.js v18.19.1 |
| Worker implementation | `inventory-worker.js` |
| Automated test file | `inventory-worker.test.js` |

## 1. Testing Overview

The purpose of testing was to verify that the Functionality 2 worker correctly processes inventory updates, calculates product availability, handles order requests and responds to errors.

Producer updates were initiated through Camunda user tasks. Order requests and seasonal rechecks were initiated using the worker's command-line interface. Results were checked against the terminal output and the local inventory store using:

```bash
node ./inventory-worker.js inspect
```

Product `P001` was seeded locally and marked as published for testing. Its publication was not performed through a live Functionality 1 integration.

| Testing method | Scenarios checked | Passed | Failed |
| --- | ---: | ---: | ---: |
| Live Camunda testing | 10 | 10 | 0 |
| Local automated testing | 16 | 16 | 0 |

The live results apply to the specific behaviour tested in each scenario, rather than every possible execution path.

## 2. Live Camunda Testing

| ID | Scenario | Test input or action | Expected result | Actual result | Status |
| --- | --- | --- | --- | --- | --- |
| L01 | Inventory update | P001; stock 50; 1 November–31 December 2026 | Save the new stock and mark the product as available. | Stock 50 saved at version 2. Product and catalogue status: `AVAILABLE`. Request accepted. | Pass |
| L02 | Out of stock | P001; stock 0; same seasonal dates | Mark the product as unavailable when no stock remains. | Stock 0 saved at version 3. Product and catalogue status: `UNAVAILABLE`. Request accepted. | Pass |
| L03 | Stock replenishment | P001; stock 100; same seasonal dates | Restore availability following replenishment. | Stock 100 saved at version 4. Product and catalogue status: `AVAILABLE`. Request accepted. | Pass |
| L04 | Out of season | P001; stock 3; 1–3 November 2026 | Mark the product as unavailable despite having stock. | Stock 3 saved at version 5. Product and catalogue status: `UNAVAILABLE`. Request accepted. | Pass |
| L05 | Invalid seasonal dates | Submit a seasonal start date after the end date. | Reject the request without changing the stored inventory. | Validation error recorded in the audit log. Stock remained at 3 and version remained at 5. | Pass - rejection |
| L06 | Unknown product | P999; stock 50; valid seasonal dates | Reject the request without creating a new product. | Product-not-found rejection recorded. No P999 record created; P001 remained unchanged. | Pass |
| L07 | Order stock deduction | Restore P001 to stock 50 (version 6); submit `ORDER-001` for 3 units. | Deduct 3 units and save the updated inventory. | Stock reduced to 47 and saved at version 7. Product remained `AVAILABLE`. Request accepted. | Pass |
| L08 | Duplicate order message | Resubmit the identical `ORDER-001` request. | Prevent stock from being deducted a second time. | Camunda reported that the message was already buffered. Stock remained at 47 and version remained at 7. | Pass - message-level deduplication |
| L09 | Notification failure and recovery | P001; stock 5; 13 November 2026–21 January 2027; enable test mode and set `simulateNotificationFailure` to Boolean `true` in Operate. | Save the inventory, queue the failed notification and recover through the retry process. | Inventory saved at version 10. Notification queued and subsequently delivered through the simulated retry service on its first attempt. | Pass - simulated recovery |
| L10 | Seasonal recheck | Publish `SEASON-001` for P001. | Recalculate seasonal availability without changing stock. | Stock remained at 5. Product and catalogue status: `AVAILABLE`. Request accepted and saved at version 11. | Pass - manual trigger |

### 2.1 Audit Log Evidence

The following entries were recorded by the worker during live testing. All timestamps are in UTC.

| Date and time | Scenario | Audit event | Details |
| --- | --- | --- | --- |
| 2026-11-29 23:29:55.142 | L01 | `SAVED` | Version 2 |
| 2026-11-29 23:34:58.671 | L02 | `SAVED` | Version 3 |
| 2026-11-29 23:39:04.872 | L03 | `SAVED` | Version 4 |
| 2026-11-29 23:41:14.957 | L04 | `SAVED` | Version 5 |
| 2026-11-29 23:42:49.801 | L05 | `REJECTED` | Invalid stock or seasonal dates |
| 2026-11-29 23:44:08.672 | L06 | `REJECTED` | Product not found or not published |
| 2026-11-29 23:48:51.489 | L07 | `SAVED` | Version 7 |
| 2026-11-30 00:06:29.593 | L09 | `SAVED` | Version 10 |
| 2026-11-30 00:06:30.060 | L09 | `NOTIFICATION_QUEUED` | Failed notification queued for retry |
| 2026-11-30 00:06:30.148 | L09 | `SIMULATED_NOTIFICATION_DELIVERED` | Notification recovery successful |
| 2026-11-30 00:09:45.333 | L10 | `SAVED` | Version 11 |

No additional save event was recorded for L08, confirming that the duplicate order message did not result in a second stock deduction.

### 2.2 Notification Recovery

The first two attempts to simulate a notification failure resulted in ordinary successful inventory updates (versions 8 and 9). The failure simulation was not activated during these attempts.

The retry scenario was successfully tested after enabling worker test mode and adding the Boolean variable `simulateNotificationFailure` directly to the intended Camunda process instance through Operate before restarting the worker.

The final notification record contained the following values:

```json
{
  "simulateNotificationFailure": true,
  "simulatePermanentNotificationFailure": false,
  "attemptsMade": 1,
  "delivered": true,
  "status": "DELIVERED"
}
```

The `attemptsMade` value represents attempts within the retry service and excludes the original failed delivery. Therefore, the notification was successfully recovered on the first retry. Inventory persistence was unaffected by the simulated failure.

## 3. Automated Testing

The automated tests were executed from the Functionality 2 directory using Node.js:

```bash
node --test ./inventory-worker.test.js
```

| ID | Test name | Result |
| --- | --- | --- |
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

### 3.1 Recorded Terminal Results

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

All 16 automated tests passed without failures, cancellations or skipped tests. These tests also covered behaviour beyond the selected live scenarios, including insufficient stock, conflicting inventory updates, read failures, worker-level duplicate detection and notification retry exhaustion.

## 4. Testing Scope and Limitations

Although all planned scenarios passed within their defined scope, the following areas require further verification:

- **BPMN execution coverage:** The live tests demonstrate selected process paths. The automated handler-coverage test confirms the presence of all 22 handlers, but does not establish that every handler or BPMN path was executed against Camunda.
- **Duplicate request handling:** Live testing demonstrated Camunda message-level deduplication. Worker-level duplicate detection and conflicting payload rejection were verified locally, but the live duplicate branch was not independently exercised.
- **Automatic seasonal scheduling:** The seasonal recheck was triggered manually. The revised 24-hour scheduler interval and its end-to-end automatic execution have not been independently verified. The previous one-minute interval produced a backlog, and obsolete active instances were cleared.
- **Producer correction:** Invalid requests were rejected without changing inventory. Completion of the subsequent producer correction user-task path has not been established by the recorded evidence.
- **External integration:** Catalogue updates, notifications and customer order initiation use local or simulated services. Integration with real external services and a shared Functionality 1 product store has not been demonstrated.
- **Persistence and concurrency:** The implementation uses a local JSON inventory store. Local conflict tests do not establish distributed concurrency or persistence across multiple workers.
- **Shared Camunda environment:** Job-type and message-name isolation must be confirmed before the worker is run against the shared university cluster again, unless the relevant jobs and messages are authorised for the group. Unrelated or unverified requests have been excluded from this evidence.

API credentials and raw runtime inventory files should remain outside version control. Only reviewed, group-owned testing evidence should be committed.

## 5. Regression testing — 6 December 2026

The inventory worker and automated test file were reorganised
to improve readability. The revised code was tested locally on
UWE csctcloud using Node.js v18.19.1.

An initial run identified a typing error: `DataTransfer` had
been entered instead of `Date` in the `today()` function.
After correcting it, all 16 automated tests passed.

- Tests: 16
- Passed: 16
- Failed: 0
- Skipped: 0

Command used:
`node --test inventory-worker.test.js`

These results confirm that the scenarios covered by the local
tests pass after the readability changes. This run did not
connect to Camunda. Live execution of the revised worker
remains to be verified.

## 6. Conclusion

Testing demonstrated that the Functionality 2 worker can process producer inventory updates, calculate availability based on stock and seasonal dates, reject invalid requests, deduct stock following orders and recover from simulated notification failures.

All 10 selected live scenarios and all 16 local automated tests passed within their respective testing scopes. These results provide evidence of the core inventory and seasonal availability functionality, while the outstanding verification requirements identify areas that remain outside the demonstrated scope.
