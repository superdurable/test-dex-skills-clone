# Translation service on Dex (Python, dex-python-sdk 1.45.17, dexcli 1.48)

## Flows
| Flow (type) | Flow ID | Role |
| --- | --- | --- |
| `DocumentSubmissionFlow` | submission number (`sub-…`) | Durable owner of a document until its account accepts it. A refusal waits 5 min (Timer) and re-offers, forever, across restarts. |
| `VendorAccountFlow` | `vendor-account-1..4` | One per account. Max 25 running, max 500 waiting (refuses when full). Closing intake drains running jobs, then the run ends; the next offered document starts a new run. |
| `TranslationJobFlow` | `translation-<submission number>` (the translation number) | One document: start at vendor, poll with heartbeats, release the account slot. |

Customer to account: `sha256(customer_id) % 4 + 1` (`models.account_for_customer`).

## Behavior worth knowing
- While intake is closed and jobs still run, new offers are refused (retried later by their submission).
- Documents that were already waiting at close are kept, never dropped: the account stays paused (no starts) until a new document arrives, which reopens it. If nothing waits, the run ends.
- Slots of jobs that end without reporting (operator stop, hard failure) are freed by a 1-minute reconcile Step.
- Each running translation holds a Worker slot (`app.py` sizes them: 4 x 25 + headroom).

## Run
```
uv venv .venv && uv pip install -r requirements.txt
dexcli dev -dex-port 18801 -web-port 18802 -open=false      # local Dex + Dex Web
.venv/bin/python -m translation_service.controller --server 127.0.0.1:18801 worker   # keep running
.venv/bin/python -m translation_service.controller --server 127.0.0.1:18801 submit CUSTOMER DOC
.venv/bin/python -m translation_service.controller --server 127.0.0.1:18801 close 2
.venv/bin/python -m translation_service.controller --server 127.0.0.1:18801 loads
.venv/bin/python -m translation_service.controller --server 127.0.0.1:18801 submission SUB_ID
.venv/bin/python demo.py 127.0.0.1:18801      # scripted end-to-end walkthrough
```
The vendor is `vendor.VendorService`, a stub with fixed results.
