# Translation service on Dex

- `translation_app/job_flow.py` – `TranslationJobFlow`: one document. Flow ID = submission number
  (operators look up / retry / stop by it). Offers itself to its account (re-offers every
  `OFFER_RETRY_SECONDS` while refused, durable across restarts), waits for a slot, then calls the vendor
  with `idempotency_key = submission number`.
- `translation_app/account_flow.py` – `VendorAccountFlow`: one long-lived Flow per vendor account
  (`vendor-account-1..4`): 25 slot workers, waiting list ≤ 500 (refuses when full), `close_intake`.
- `translation_app/controller.py` – controller + CLI (`translation-ctl run | submit | status | retry | stop | close-account | accounts`).

Run: `pip install -e .`, set `DEX_TEST_SERVICES_URL` and `DEX_SERVER_ADDRESS` (host:port of Dex), then
`translation-ctl run` (Worker) and the other commands from anywhere. Tests: `pytest tests` (needs a Dex server).

## Assumptions
- Customer → account: SHA-256 of customer ID mod 4 (stable).
- Closing an account: waiting documents never start there; they are handed back to their jobs, which re-offer
  (so they re-open the account once it has shut down). While closing, offers are refused; running translations finish.
- A "retry" starts a new run of a failed/canceled/terminated job (same number, same vendor key, so the vendor
  does not translate twice). Stopping a job frees its slot within `MONITOR_POLL_SECONDS`.
- Vendor 4xx (except 408/409/425/429) fails the job at once; other errors retry for up to 48 h.
- Not exercised: the 500-waiting refusal path (needs >525 documents) and Worker-crash recovery.
