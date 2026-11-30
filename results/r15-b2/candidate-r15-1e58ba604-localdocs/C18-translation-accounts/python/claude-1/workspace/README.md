# Translation service on Dex (Python, dex-python-sdk 1.45.17)

Files: `translation_app.py` (Flows), `controller.py` (starts Worker+Client, all user actions, state reads).
Setup: `python -m venv .venv && .venv/bin/pip install dex-python-sdk httpx`.
Run: `dexcli dev -dex-port 28801 -web-port 28802 -zd-data-dir ./.dexdata`, then
`DEX_SERVER_ADDRESS=localhost:28801 python controller.py serve` and, in other shells,
`controller.py submit CUSTOMER DOC LANG | close-account account-1 | stats | submission S-...`.

Design
- `DocumentSubmission` (ID `S-…`, the submission number, returned at once): offers the document to its
  account (customer hash -> one of 4 accounts) and retries forever (full/closing/lock busy) until the translation job exists.
- `VendorAccountIntake` (ID `vendor-account-<name>`): 25 worker chains, 500-document waiting list (refuses when full),
  counters `waiting`/`running` in one locked Attribute (read by `stats`). Close = no new starts, running ones finish, run completes.
- `TranslationJob` (ID `T-…`, the translation number): one Step calls the vendor with a stable idempotency key,
  heartbeats during the call (up to 7h), retries for 30 days.

Assumptions
- Translation number = `T-` + submission suffix; account names `account-1..4` (sent as vendor `account`).
- On close, documents still waiting are not started; their submissions notice the run ended and park until the
  account is open again (a newly sent document reopens it), then re-offer automatically. Nothing is lost across restarts.
- An operator retry of a failed job outside the account is not counted against the 25 limit.
- Submissions poll every 10-20 s (Confirm/Parked); stats of a closed account show 0/0.
