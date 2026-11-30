# Translation service on Dex (Rust)

Run: `DEX_SERVER_ADDRESS=host:port DEX_TEST_SERVICES_URL=... [CONTROLLER_ADDRESS=127.0.0.1:8080] cargo run`
(Dex Server address defaults to 127.0.0.1:8801; for local work start `dexcli dev` first.)

Controller (JSON over HTTP): `POST /submissions`, `GET /submissions/{S}`, `GET /translations/{T}`,
`POST /translations/{T}/retry|stop`, `GET /accounts`, `GET /accounts/{A}`, `POST /accounts/{A}/close`.

## Design
- `TranslationFlow` (Flow ID = translation number `T-…`): one vendor call, vendor reference = translation number.
- `AccountFlow` (Flow ID `intake-account-N`): 25 slot Steps, waiting Channel capped at 500 by a locked
  admission RPC, closable intake. Slots poll the translation run by Run ID and free themselves when it closes.
- `SubmissionFlow`: durable offer loop; refused or busy -> offers again every 15 s; opens the account run
  when none is running. Documents handed back by a closing account become new submissions.
- Customer -> account: FNV-1a(customer_id) % 4.

## Assumptions / limits
- A document sent while an account is still draining after a close waits (offered every 15 s) and opens the
  account again once the old run has shut down.
- Operator stop works on a started translation; a document still in an account's waiting list has no translation job yet.
- Retry of a failed/canceled translation goes back through the account (limits apply).
- "waiting" counts the account's own list (<=500), not documents held by submissions that were refused.
