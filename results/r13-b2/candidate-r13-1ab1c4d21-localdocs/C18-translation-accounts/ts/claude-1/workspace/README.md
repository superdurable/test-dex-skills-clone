# Translation service (Dex, TypeScript)

Run: `DEX_FLOW_SERVICE_ADDRESS=<dex gRPC addr> DEX_TEST_SERVICES_URL=<vendor url> PORT=8080 npm start`
(`npm install` first; `npm run typecheck`).

Flows (`src/`):
- `TranslationFlow` – one document, one vendor call (Flow ID = translation number; vendor reference `translation-<number>`).
- `SubmissionFlow` (ID `submission-<number>`) – owns a document until its account started it; re-offers every 15 s if refused or handed back; durable.
- `TranslationAccountFlow` (ID `translation-account-<0..3>`) – one long-lived run per vendor account: 25 slots, 500 waiting (Channel), closable intake.

Controller (`src/controller.ts`, HTTP in `src/main.ts`):
- `POST /translations {customerId,documentName,targetLanguage}` -> `{submissionNumber}`
- `GET /translations/:n`, `POST /translations/:n/retry`, `POST /translations/:n/stop`
- `GET /accounts`, `GET /accounts/:i`, `POST /accounts/:i/close`

Assumptions: customer -> account = sha256(customerId) mod 4; vendor account names `account-0..3`;
closing hands waiting documents back to their submissions, which re-offer after 15 s (so they reopen the account);
a retry of a failed/stopped translation reuses the same vendor reference.
