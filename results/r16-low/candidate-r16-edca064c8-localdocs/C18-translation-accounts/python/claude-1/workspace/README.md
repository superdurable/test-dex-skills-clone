# Translation service on Dex (Python)

Install: `pip install .` (declares `dex-python-sdk==1.45.17`, `httpx`). Needs a running Dex server
(`DEX_SERVER_ADDRESS`, default `127.0.0.1:8801`) and `DEX_TEST_SERVICES_URL` for the vendor service.

Run: `python -m translation_app.controller serve` (Worker), then e.g. `submit CUSTOMER DOC LANG`,
`accounts`, `account NAME`, `close-account NAME`, `translation TR-…`, `stop TR-…`, `retry TR-…`,
`submission S-…`. `TranslationController` is the same API for code. `tests/` holds real-server scenarios.

Design
- `TranslationJobFlow` (Flow ID = translation number `TR-<submission number>`): one vendor call,
  reference `translation-<number>` on every attempt/retry; heartbeats keep the up-to-6h call alive.
- `VendorAccountFlow` (Flow ID = `vendor-account-1..4`, customer → account by SHA-256): 25 worker
  Steps = max 25 running; `admit_document` RPC (locked state) refuses at 500 waiting or when closed.
  Workers start each job as a top-level Flow and watch its run status. Counts: Attribute `account-state`.
- `SubmissionFlow` (Flow ID = submission number): offers the document until accepted (timer loop,
  survives restarts); starts the account Flow if it is not running (reopens a closed account).
- Close: `close_account_intake` marks it closed; waiting documents are handed back to their
  submission (offered again only after that account run ended, so they reopen it afterwards); running
  jobs finish; the account Flow then completes.

Assumptions: waiting documents at close are re-offered (reopening the account), not translated before
shutdown; a duplicate admit after an unknown RPC outcome is harmless (the job start is idempotent per
translation number); an operator retry keeps holding its account slot while its new run is open;
Dex Web visualization of the multi-Flow file was not done (analyzer wants one Flow per file).
