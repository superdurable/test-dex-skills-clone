# Translation service on Dex (Rust)

Run: start a Dex server (`dexcli dev`), then
`DEX_SERVER_ADDRESS=127.0.0.1:8801 DEX_TEST_SERVICES_URL=<vendor url> CONTROLLER_ADDR=127.0.0.1:8080 cargo run`.
`.dev/up.sh` starts a private dev server (port 18811) plus the controller (port 18081) for local checks.

## Controller (HTTP/JSON, `src/main.rs`)
| Action | Call |
| --- | --- |
| Submit a document | `POST /submissions {"customer_id","document_name","target_language"}` -> `submission_number` (= translation number) |
| Look up / retry / stop | `GET /translations/{n}`, `POST /translations/{n}/retry`, `POST /translations/{n}/stop` |
| Close an account's intake | `POST /accounts/{account-1..4}/close` |
| Waiting / translating per account | `GET /accounts`, `GET /accounts/{account}` |

## Design
- `TranslationFlow` (Flow ID = translation number): one per document. It offers itself to its account until accepted
  (refused, full, closing or unreachable account -> offered again after a pause, durably), waits to be granted a slot,
  then makes the vendor call with idempotency key = translation number (method/heartbeat timeout 7h, call timeout 6.5h).
- `VendorAccountFlow` (Flow ID `vendor-account-N`): long-lived, 25 slot Steps = at most 25 running; waiting list = a Channel
  capped at 500 (admission RPC answers `Full`). Slots hold their slot until the translation run closes
  (completed, failed or stopped). Customer -> account is a stable FNV-1a hash of `customer_id`.
- Close: sets `closing`, wakes idle slots, running translations finish, then documents still waiting are handed back to
  their translation jobs and the Flow completes. A later document starts a new run (opens the account again).

## Assumptions
- Translation number = submission number. Retry starts a new run of the same Flow ID and goes through the account again
  (so limits hold); only failed/canceled/terminated translations can be retried.
- Documents waiting when an account is closed are not lost: they are offered again after 5 minutes, which reopens the account.
- A stopped document that is still waiting keeps counting as waiting until its turn comes, then is skipped.
- Permanent vendor 4xx answers (except 408/429) fail the translation without retries; other failures retry (5 attempts).
- A closed account reports 0 waiting / 0 translating, intake `closed`.
- Dex server 0.1.37 ignores RPC lock waits, so busy-lock answers are retried briefly in the callers.
