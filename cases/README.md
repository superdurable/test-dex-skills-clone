# Cases (batch 1)

Each case directory holds `PROMPT.<lang>.md` (runner-visible; the bodies differ only in the
language sentence), `rubric.md` (grader only), `reference/SOURCES.md`, `reference/<lang>/`
(the reference answer: Flow plus a minimal controller), and `leak-patterns.txt` (used with
`harness/leak-patterns-common.txt`). Since 2026-11-27, a case with external services also holds
`services.json`: the provided mock services the harness runs for each job (see
`harness/mock-services/README.md`). C3 and C12 have no external services. All sources were read at `origin/main`
`06defb7614a3077912885de13c0c022e95102f9c` (2026-11-23); the source paths are unchanged at
`e3a1fd393`.

Objective checks: `harness/objective-checks.sh <workspace> <lang>` (compile or typecheck plus
`dexcli visualize`). There is no controller smoke test, so rubrics verify client calls by reading
the code.

Rules for the business: each case's business differs from every business described in its
reference example and design-pattern page. Leak audit: reading the case's own product example
(C1 customer-refund manager approval, C2 money-transfer) voids the run; reading design-pattern
examples is only counted.

| Case | Business (rewritten) | Languages | Reference source (`origin/main`) | What it tests |
| --- | --- | --- | --- | --- |
| C1 `C1-expense-approval` | Expense claims: manager approval, 3-day escalation to the finance director, one payroll payment | TS, Python, Go, plus `unspecified` (default language should be TS) | `examples/*/products/customer-refund` (Go: `managerapproval/`); escalation wait from `patterns/deferred-choice` | Human decision wait, durable deadline, single winning decision, idempotent external payment, controller start / RPC / Attribute read |
| C2 `C2-stock-transfer` | Stock moved between two warehouses in four stages, reversed after 1 hour of failures | TS, Python, Java | `examples/*/products/money-transfer` | Per-stage retry, failure route to compensation, reversal, a stable reference per external effect, readable status |
| C3 `C3-auction-bids` | Auction lot open for years: concurrent bids, seller ends it with a note, unsold after 30 days without bids, last 2,000 bids kept | TS, Python, Rust | No single example: `patterns/inactiveness-tracker-timer` + `patterns/sequentially-chunked-attribute-map`, shaped by `design-patterns/inbound-event-loop.mdx` and issue #2184 | Concurrent bid admission, ordered history, drain on end, chunked storage with a retention rule (#2184), paged reads |
| C4 `C4-budget-revision` | Department budget adjustments checked concurrently, applied one at a time across three stages | TS, Python, Go | `examples/*/patterns/critical-section` | Mutual exclusion across several Steps (token, not an Attribute lock), release on every exit, join and report |
| C5 `C5-supplier-confirmation` | Supplier confirms or declines a purchase order; buyer can cancel; auto-cancel after 48 hours | TS, Python, Java | `examples/*/patterns/deferred-choice` | First event wins, declared priority, a buyer cancel as one more event; no-regression control |
| C6 `C6-print-order` | Print order: all photos rendered at once, packing summary when all are done | TS, Python, Rust | `examples/*/patterns/parallel` (`AwaitParallelStepsFlow`) | Dynamic fan-out and wait-for-all join, each result counted once |

# Cases (batch 2)

Phase A only (2026-11-24): prompts, rubrics, `reference/SOURCES.md`, and leak patterns. The
reference code (`reference/<lang>/`) is written in phase B after the owner reviews the prompts.
Sources read at `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`.

Rules are the batch-1 rules plus two owner requirements: every pattern page not graded in batch 1
is the graded core of at least one case, and the business stories differ from every
design-pattern page and every story under `examples/`. Leak rule for batch 2 (owner, 2026-11-24): reading the
case's own pattern example or pattern page is counted, never voided, as in batch 1, because the
skills link those example folders; the business stories differ, so copying an example does not
score. See each `leak-patterns.txt`.

Third languages: Go 5 (C8, C12, C16, C17, C20), Java 5 (C7, C10, C11, C15, C19), Rust 4 (C9, C13,
C14, C18). C20 must use Go: `products/ai-agent` exists only in Go, Python, and TypeScript.

| Case | Business | Languages | Patterns graded | Source examples (`origin/main`) |
| --- | --- | --- | --- | --- |
| C7 `C7-adoption-withdrawal` | Shelter adoption: home visit as its own job, applicant may withdraw, counselor decides | TS, Python, Java | Cancel with child Flows; deferred choice priority | `patterns/cancel-case` (Rust `control_patterns/cancel_case`) |
| C8 `C8-parking-revenue-sync` | Parking takings exported to the treasury ledger every 6 hours; run now, skip, operator retry or skip per failed export | TS, Python, Go | Cron schedule; manual recovery; keyed operator decisions | `patterns/cron`, `patterns/intervention` |
| C9 `C9-refill-reminders` | Prescription refill reminders at a picked local time, then every 3 days until refill or STOP; unreadable times | TS, Python, Rust | Reminder; WaitFor failure recovery (behavior graded) | `patterns/reminders`, `primitives/proceed-on-wait-failure` |
| C10 `C10-visa-filing` | Visa filing: portal submit, multi-day security check with status lookups only, live status, 14-day legal deadline | TS, Python, Java | Polling; Execute failure recovery; graceful timeout; responsive update by Stream or Attribute match (either passes since 2026-11-26) | `patterns/polling`, `patterns/recovery`, `patterns/timeout`, `primitives/stream` |
| C11 `C11-hotel-room-registry` | Live hotel room state, SQL for analysts, early response on register once the property system's registration number is saved (since 2026-11-26), screens refresh on change | TS, Python, Java | Entity store; wait for Step completion; wait for Attribute match; root Flow admission | `patterns/entity-store`, `patterns/wait-for-step-completion`, `products/job-post` (revision wait) |
| C12 `C12-climbing-gym-members` | Gym member directory by card number and a paged check-in log, per gym | TS, Python, Go | Hash-partitioned AttributeMap; AttributeMap partitioning choice (chunked log reused from C3) | `patterns/hash-partitioned-attribute-map`, `patterns/sequentially-chunked-attribute-map` |
| C13 `C13-archive-digitization` | Archive boxes through OCR and image clean-up side by side; archivist can stop after the current box | TS, Python, Rust | Interruptible execution; static parallel Steps; time budget for long-running Steps (item 11, since 2026-11-26) | `patterns/interruptible`, `patterns/parallel` (static) |
| C14 `C14-ambulance-dispatch` | Locate an address with three billed geocoders, then dispatch the first two of five stations' crews | TS, Python, Rust | First-win parallel Steps; partial join (cancelling) | `patterns/parallel` (first-win), `patterns/workflow-patterns/partial_joins` (Rust `src/workflow_patterns`) |
| C15 `C15-catalog-migration` | Library catalog migration: read export pages while writing records in order; finish after the last write | TS, Python, Java | Drain internal Channels | `patterns/drain-channels/internal` (Go `internal-drain`, Rust `patterns/drain_channels`) |
| C16 `C16-water-meter-bursts` | Smart water meter bursts: per-meter order, nothing open for quiet meters, no reading lost | TS, Python, Go | Drain an external Channel; root Flow admission (start-or-send) | `patterns/drain-channels/external-publishing` |
| C17 `C17-survey-fieldwork` | Survey studies over up to 500 panels; full study waits for all fieldwork, quick study closes at half and stops the rest | TS, Python, Go | Top-level child Flows with business identity (not SubFlows): wait for all, wait for half, stop the rest | `patterns/child-flows-business-identity` (Rust `control_patterns/child_flows_business_identity`) |
| C18 `C18-translation-accounts` | Document translation over 4 vendor accounts, 25 running and 500 waiting each, durable resubmission | TS, Python, Rust | Parallel SubFlows: long-lived parent, partitioning, back pressure | `patterns/parallel-subflows` (long-lived, submit) |
| C19 `C19-exam-sheet-marking` | Exam marking sessions fed in bursts, 10 gradings at once, session ends itself when idle | TS, Python, Java | Parallel SubFlows: short-lived parent | `patterns/parallel-subflows` (short-lived) |
| C20 `C20-travel-assistant` | Employee travel chat assistant with approved bookings, Stop, years-long history | TS, Python, Go | Durable AI agents (skill pattern); Stream responsive update (item 8, since 2026-11-26) | `products/ai-agent` |

## Pattern coverage

Every page under `docs/content/design-patterns/` and every pattern of
`skills/dex-sdk/references/core/patterns.md` that has no page, mapped to the cases that grade it.

| Pattern | Graded core in | Also appears in |
| --- | --- | --- |
| `attribute-map-partitioning` (choice page) | C12 | C3, C20 |
| `cancel-case` | C7 | |
| `critical-section` | C4 | |
| `deferred-choice` | C5 | C1, C7 |
| `drain-channels` (index) | C15, C16 | C3 |
| `drain-internal-channels` | C15 | |
| `draining-channel-for-external-publishing` | C16 | C3 (drain on end) |
| `durable-timer` (index) | C3, C8, C9 | C1 |
| `durable-timer/cron` | C8 | |
| `durable-timer/inactiveness-tracker-timer` | C3 | |
| `durable-timer/reminder` | C9 | |
| `entity-store` | C11 | |
| `failure-handling` (index) | C8, C9, C10 | C2, C4 |
| `failure-handling/execute-failure-recovery` | C10 | C2, C4, C14 |
| `failure-handling/graceful-timeout` | C10 | |
| `failure-handling/manual-recovery` | C8 | |
| `failure-handling/wait-for-failure-recovery` | C9 (behavior; validation in Execute also passes) | |
| `hash-partitioned-attribute-map` | C12 | |
| `inbound-event-loop` | C3 | |
| `interruptible` | C13 | |
| `parallel` (index) | C6, C13, C14 | C4 |
| `parallel/await` | C6 | C4 |
| `parallel/dynamic` | C6 | C4 |
| `parallel/first-win` | C14 | |
| `parallel/static` | C13 | |
| `parallel-subflows` (index) | C18, C19 | C7 |
| `parallel-subflows/basic` | | |
| `parallel-subflows/back-pressure` | C18 | |
| `parallel-subflows/long-lived-parent` | C18 | |
| `parallel-subflows/partitioning` | C18 | |
| `parallel-subflows/short-lived-parent` | C19 | |
| `parallel-subflows/wait-for-half` | | |
| `subflows/child-flows-with-business-identity` | C17 | |
| `polling` | C10 | |
| `responsive-update` (index) | C10, C11, C20 | |
| `responsive-update/attribute-match` | C11 | C10 (one of two accepted mechanisms) |
| `responsive-update/step-completion` | C11 | |
| `responsive-update/stream` | C20 (item 8, since 2026-11-26) | C10 (one of two accepted mechanisms) |
| `sequentially-chunked-attribute-map` | C3 | C12, C20 |
| `workflow-dsl` | C21 | |
| Skill only: Root Flow admission | C11, C16 | C1 |
| Skill only: Partial join and reset | C14 (cancelling variant; the reset of a non-cancelling round is not graded) | |
| Skill only: Durable AI agents | C20 | |
| Skill only: Control structures, "Several waiters for one event" | C8 | C7 |

# Cases (batch 3)

Phase A only (2026-11-25): prompt, rubric, `reference/SOURCES.md`, and leak patterns. Reference
code after the owner reviews the prompt. Sources read at `origin/main` `bb555b679` (the Workflow
DSL pattern, #2298); the deal-dsl examples last changed at `899d5a281` (#2296). Rules as in
batch 2. Run it only with a skills snapshot that contains the Workflow DSL pattern.

| Case | Business | Languages | Patterns graded | Source examples (`origin/main`) |
| --- | --- | --- | --- | --- |
| C21 `C21-claim-procedures` | Insurance claim procedures published by operations as documents; claims keep their starting procedure; document rounds loop; answers through an API | TS, Python, Rust | Workflow DSL: definition snapshot, publish-time validation, one Step execution per task, keyed answer ChannelMap, idempotency key per round | `products/deal-dsl` (Python, Rust `deal_dsl`) |
