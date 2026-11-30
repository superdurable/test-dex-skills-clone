# Translation service (Dex, TypeScript)

Run: `npm install`, then `DEX_FLOW_SERVICE_ADDRESS=<dex host:port> DEX_TEST_SERVICES_URL=<vendor url> PORT=3000 npm start`.
`npm run typecheck` checks types.

## Flows
- `TranslationFlow` (Flow ID = translation number = submission number): one vendor call, keyed by the number.
- `VendorAccountFlow` (Flow ID `vendor-account-<account>`, 4 accounts): 25 slots, a waiting list of at most 500,
  intake close, shut down. Starts and watches one `TranslationFlow` per document.
- `SubmissionFlow` (Flow ID `submission-<number>-<generation>`): owns a document until an account accepts it.

## Controller (HTTP, `src/main.ts`; logic in `src/controller.ts`)
- `POST /submissions {customerId, documentName, targetLanguage}` -> 202 `{submissionNumber, account}`
- `GET /accounts`, `GET /accounts/:account` -> `{state, waiting, running}`
- `POST /accounts/:account/close`
- `GET /translations/:number`, `POST /translations/:number/stop`, `POST /translations/:number/retry`
