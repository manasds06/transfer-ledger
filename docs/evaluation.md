# Evaluation results

Written by `npm run eval`. 1500 seeded scenarios, each played through the real code and a real Postgres database, approving every proposed fix. In the snag group something cannot move, so the customer sells it, leaves it behind or cancels; those transfers have no fault, one or two.

| Measure | Result |
|---|---|
| Faults noticed | 97.4% (1737 of 1783) |
| Faults given the right cause | 96.2% (1715 of 1783) |
| Breaks raised that match no fault | 7.5% (140 of 1877) |
| Fault-free transfers with a false alarm | 5.7% (23 of 406) |
| Final books exactly right after approvals | 100.0% (1500 of 1500) |

15 further faults had nothing left to act on, so they are not counted.

| Group | Scenarios | Faults | Noticed | Right cause | False alarms | Books right |
|---|---|---|---|---|---|---|
| clean | 300 | 0 | n/a | n/a | 28 | 100.0% (300 of 300) |
| single | 500 | 500 | 100.0% (500 of 500) | 99.2% (496 of 500) | 40 | 100.0% (500 of 500) |
| combined | 400 | 999 | 95.8% (957 of 999) | 94.1% (940 of 999) | 36 | 100.0% (400 of 400) |
| snag | 300 | 284 | 98.6% (280 of 284) | 98.2% (279 of 284) | 36 | 100.0% (300 of 300) |

## By fault type

| Type | Faults | Right cause | Wrong cause | Missed | False alarms of this type |
|---|---|---|---|---|---|
| MISSING_POSITION | 358 | 341 | 0 | 17 | 70 |
| DUPLICATE_MESSAGE | 362 | 334 | 2 | 26 | 61 |
| WRONG_QUANTITY | 394 | 371 | 20 | 3 | 0 |
| LATE_DIVIDEND | 336 | 336 | 0 | 0 | 0 |
| STUCK_TRANSFER | 333 | 333 | 0 | 0 | 7 |
| UNEXPLAINED | 0 | 0 | 0 | 0 | 2 |

## Wrong causes

| Fault | Reported as | Count |
|---|---|---|
| WRONG_QUANTITY | DUPLICATE_MESSAGE | 9 |
| WRONG_QUANTITY | UNEXPLAINED | 9 |
| DUPLICATE_MESSAGE | UNEXPLAINED | 2 |
| WRONG_QUANTITY | MISSING_POSITION | 2 |

## What the misses are

- **Two faults that cancel out.** A delivery is lost and the sender's retry gets through, or one of two equal lots is lost and the other repeated. The books agree, so there is nothing to find. The fault still counts as missed.
- **Quantities that look like something else.** Lots are matched by quantity. If 50 shares become 5 and the account also has a real lot of 5, the books look exactly like one lot repeated and one lost. If a garbled delivery is also retried, it shows up as an extra lot of unknown cause. The fix is still right, but the stated cause is not.
- **Slow messages.** By design, 1 message in 100 takes longer than the 24 hours the detector allows. It is reported as missing, then as a duplicate when it arrives after the correction. This causes most of the false alarms, so that rate depends on the delays assumed here.

Approving everything always led to correct books here, partly because Northgate's own ledger is never wrong in this simulation.

## Seeds to look at

Replay one with `npm run eval -- --seed N`.

| Kind | First seeds |
|---|---|
| Missed fault | 809, 820, 887, 914, 977, 984, 996, 999, 1001, 1025, 1032, 1035 |
| Wrong cause | 393, 645, 649, 719, 902, 907, 914, 984, 999, 1012, 1025, 1032 |
| False alarm on a clean transfer | 4, 19, 44, 45, 72, 80, 174, 189, 212, 221, 225, 228 |
| Books still wrong | none |
