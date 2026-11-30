# Translation service (Dex, Python)

Packages: `dex-python-sdk` 1.45.17 (async surface). Run with `uv sync`, then `dexcli dev` (keep stdin open).

- `translation_service/translation_job.py` – `TranslationJobFlow`; Flow ID = translation number (also the submission number).
- `translation_service/vendor_account.py` – `VendorAccountFlow`; Flow ID = `vendor-account-N`. Holds the ledger (waiting, running, outbox).
- `translation_service/vendor.py` – vendor stand-in returning fixed results.
- `translation_service/app.py` – Registry, Worker, Client wiring.
- `translation_service/controller.py` – submit, close intake, stop, status, account loads, `demo`.

```
uv run python -m translation_service.controller --server HOST:PORT demo
DEX_SERVER=HOST:PORT uv run pytest tests      # use a fresh dexcli dev; account IDs are fixed
```

## Behaviour and assumptions
- Customer -> account: SHA-256 of customer ID modulo 4 (stable). Limits (25 running, 500 waiting) are start input of the account Flow (`AccountPolicy`).
- A submission starts the job Flow and returns its number at once. The job offers itself to its account; if refused (waiting list full, or intake closing) it waits 5 minutes (durable Timer) and offers again, indefinitely. No Flow timeout on jobs, so nothing is dropped.
- An offer takes a free running slot directly; otherwise it joins the waiting list (max 500) or is refused.
- Close intake: the account refuses new offers, hands waiting documents back to their jobs (they re-offer after 5 min, which reopens the account once it has shut down), lets running ones finish, then its Flow completes. A later offer starts a new run of the same account Flow ID.
- Operators read waiting/running per account from the ledger Attribute (`get_account_load`).
- A job stopped by an operator does not report; the account checks its jobs every 10 minutes and frees such slots.
- A vendor failure after retries ends the job as failed, after releasing its slot.
- No Summary/Display FDG views, no Dex Web start form; `dexcli visualize` reports no errors (one start-form warning). Retrying a job is left to Dex Web.
- Tests keep the real 5/10 minute durations, so re-offer after close and stopped-slot reconciliation are not exercised end to end.
