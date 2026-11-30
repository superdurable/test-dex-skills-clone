# Translation service on Dex (TypeScript)

- `src/translation-job-flow.ts`: `TranslationJobFlow`, one document. The Flow ID is the translation number. It offers the document to its vendor account (retrying after a fixed delay while refused), waits for a slot, translates through the vendor with a long polling Execute, gives the slot back, and on failure waits for an operator `retryTranslation`.
- `src/vendor-account-flow.ts`: `VendorAccountFlow`, one per vendor account (`vendor-account-0..3`). It holds at most 500 waiting and 25 running documents, closes its intake on request, and shuts down when the running documents are done. A later offer starts it again.
- `src/accounts.ts`: limits and the stable customer to account mapping. `src/vendor.ts`: vendor stand-ins with fixed results.
- `src/controller.ts`: the controller (start, submit, look up, retry, stop, close intake, read account load). `src/demo.ts` drives it.

Run: `dexcli dev`, then `npm install && npm run demo [serverAddress]`.
