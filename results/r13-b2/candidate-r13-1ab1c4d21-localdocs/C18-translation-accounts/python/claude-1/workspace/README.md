# Translation service on Dex

Run: `python -m venv .venv && .venv/bin/pip install -r requirements.txt`, then with `dexcli dev` running
(`DEX_SERVER_ADDRESS`, default 127.0.0.1:8801) and `DEX_TEST_SERVICES_URL` set:

    .venv/bin/python -m translation_app.controller run              # worker + client (long running)
    .venv/bin/python -m translation_app.controller submit CUST DOC LANG
    .venv/bin/python -m translation_app.controller close 0          # close account 0's intake
    .venv/bin/python -m translation_app.controller accounts         # waiting / translating per account
    .venv/bin/python -m translation_app.controller translation NUMBER | retry NUMBER | stop NUMBER

`TranslationApp` in `translation_app/controller.py` exposes the same actions as async methods.
`scripts/smoke.py` is a manual end-to-end check.

## Design
- `TranslationJobFlow` (Flow ID = translation number): one Step calling the vendor with idempotency key = number; heartbeats during the call (up to 6h); 4xx fails at once, other errors retry.
- `VendorAccountFlow` (`vendor-account-N`, one long-lived run per open intake): 25 worker slots, waiting list in a Channel (max 500, counter-checked under an admission lock), counters waiting/translating in one locked Attribute. Starts a TranslationJobFlow per document and holds the slot until that job closes.
- `SubmissionFlow` (`submit-<number>`): durable offer loop; re-offers on refusal (full/closed) every `TRANSLATION_RETRY_SECONDS` (10), opens a shut-down account by starting its Flow.
- Customer -> account: sha256(customer) mod 4.

## Assumptions
- Submission number = translation number (`T-<account>-<hex>`).
- Closing: queued documents are not started; they are handed back to a new submission that re-offers after `TRANSLATION_REOFFER_HOLD_SECONDS` (30), which reopens the account. While the old run is still draining, offers are refused ("closed") and retried; the account reopens once it has shut down.
- Retry = new offer through the account (respects the 25 limit); allowed for failed/stopped jobs. Stop works while offering, waiting in the account, or running (best effort in the instant a document moves from queue to job).
- One Worker process serves up to 256 concurrent tasks (server cap); each running vendor call holds one, so more than ~230 simultaneous translations across accounts would queue behind it. Run more Worker processes to raise that.
- Account status counts `waiting` until a slot actually starts the job.
