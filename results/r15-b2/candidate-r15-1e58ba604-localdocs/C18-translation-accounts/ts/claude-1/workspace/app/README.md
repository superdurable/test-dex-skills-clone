# Translation service on Dex (TypeScript)

## Run
```
npm install && npm run build
# a Dex server (e.g. `dexcli dev --dex-port 38801 --web-port 38802 --zd-data-dir <dir>`)
DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:38801 DEX_TEST_SERVICES_URL=<vendor base url> PORT=8080 npm start
```
Optional: `POLL_SECONDS` (10, how often a slot / submission checks progress), `REFUSED_RETRY_SECONDS` (30, re-offer delay after a refusal).

## Controller (HTTP, src/main.ts -> src/controller.ts)
| Action | Call |
| --- | --- |
| submit a document (returns submission + translation number at once) | `POST /submissions {customerId, documentName, targetLanguage}` |
| read a submission / translation | `GET /submissions/:S-…`, `GET /translations/:T-…` |
| retry (failed/stopped) / stop a translation by its number | `POST /translations/:T-…/retry`, `POST /translations/:T-…/stop` |
| close an account's intake | `POST /accounts/ACC-1/close` |
| waiting / being translated per account | `GET /accounts` |

## Flows
- `TranslationFlow` (Flow ID = translation number `T-x`): the tracked job. One Step calls the vendor with the stable
  idempotency key `T-x:<attempt>`; no heartbeat/method timeout shorter than the vendor's 6 h (7 h used); retried for 14 days.
- `VendorAccountFlow` (Flow ID `vendor-account-ACC-n`, 4 accounts): one run per open period. 25 slot Steps (= max 25
  running) each take one document from a Channel and run its `TranslationFlow` to its end. The `admit` RPC refuses with
  `full` at 500 waiting (the waiting list never grows) or `closed`. Counts live in the `ledger` Attribute (one lock).
  `closeIntake` stops new starts, running translations finish, the last slot completes the run.
- `TranslationSubmissionFlow` (Flow ID = submission number `S-x`): created at once for the customer, durable across
  restarts. It offers the document to its account (starting/reopening the account run when none is running), re-offers
  after a refusal or when the account closed/shut down without it, and follows the translation to its end.
  It never gives up (retries for 30 days per step).

## Assumptions
- Customer -> account: sha256(customerId) mod 4 (stable). Vendor account names are `ACC-1..ACC-4`.
- Documents still waiting when an account closes are not translated there; they return to their submissions and are
  re-offered every `REFUSED_RETRY_SECONDS`. That re-offer reopens the account once it has shut down (a document
  sent after shutdown opens it again). While the account is only draining, offers are refused as `closed`.
- "Waiting" in `GET /accounts` includes documents admitted but not yet started, also while an account is closing.
- Retry creates attempt n+1 (new vendor key) and goes through the account queue again; only failed/stopped
  translations can be retried. Stopping cancels the submission and the translation job; a stopped waiting document never starts.
- A permanent vendor error (4xx other than 408/409/429) fails the translation; everything else is retried.
- Account slot count and worker capacity: one Worker with 256 task slots (server cap); scale by running more Workers.
- Operator RPCs that hit the ledger lock are retried with backoff (the lock is only held for short bookkeeping).
