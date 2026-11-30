# Translation service on Dex

Run: `npm install && npm run build`, then with a Dex server reachable at `DEX_FLOW_SERVICE_ADDRESS`
(default `127.0.0.1:8801`) and `DEX_TEST_SERVICES_URL` set: `npm start` (controller on `PORT`, default 8080).
Optional: `OFFER_RETRY_SECONDS` (30), `TRACK_POLL_SECONDS` (15), `VENDOR_ACCOUNTS`, `WORKER_SLOTS`.

## Flows
- `SubmissionFlow` (ID `S-<id>` = submission number): offers a document to its account until accepted.
  Refusals (list full, account closing, lock busy, errors) loop on a durable Timer — never fail, survive restarts.
- `VendorAccountFlow` (ID `vendor-account-<account>`): one run per open period. 25 slot Steps, a 500-document
  waiting Channel, admission/close RPCs sharing one lock (long-lived parent + back-pressure patterns).
- `TranslationFlow` (ID `T-<id>` = translation number): the per-document job; one vendor call, idempotency key
  `translation-<submission number>`, 8h method/heartbeat timeout, 7-day retry window. Operators look up / stop
  it by translation number (`dexcli flow ...` or `POST /translations/:n/stop`).
- Customer -> account: stable FNV-1a hash of customerId over the 4 accounts.

## Controller
`POST /submissions {customerId,documentName,targetLanguage}`, `GET /submissions/:S`, `GET /translations/:T`,
`POST /translations/:T/stop`, `POST /accounts/:account/close`, `GET /accounts` (waiting / translating per account).

## Assumptions
- Closing intake: running translations finish; documents still waiting are handed back as new submission
  offers (`<S>.r<n>`) and are accepted again (reopening the account) only after it has shut down — i.e. a
  document sent after the close reopens it. Closed accounts report `closed` with 0/0.
- A slot is freed when the translation run is closed (done, failed, or stopped), checked by polling its run status.
- "Retry" of a failed translation is an operator action (time travel via dexcli/Dex Web); not wrapped in the controller.
- "Waiting" can briefly undercount by a document being moved from the list to a slot. A lost-reply admission retry
  could in rare cases queue a document twice; the translation Flow ID/vendor key make the translation itself single.
- The account's Worker needs one slot per running translation (default 160 slots).
- Verified locally against `dexcli dev` and the provided vendor service: 25-slot cap, 500 list, refusals retried,
  close/shutdown/reopen, restart mid-run. Not tested: the 500-full refusal path under the real 6h durations.
