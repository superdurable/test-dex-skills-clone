# Document translation

The TypeScript application runs a Dex worker and a minimal JSON HTTP controller. It uses the released `@superdurable/dex` 1.45.16 SDK and the vendor endpoint described in [SERVICES.md](SERVICES.md).

## Run locally

Use Node.js 22 or newer and a running Dex Server. For an isolated local server, pick two free ports and a state directory owned by this application. Keep the state directory when restarting Dex.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.local/dex-state" --connectors-mcp=false --open=false
```

In another terminal, with `DEX_TEST_SERVICES_URL` set to the supplied service URL, run:

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=8080 npm start
```

The controller binds to `127.0.0.1` by default. `HOST` and `PORT` override its address. `DEX_BLOB_CACHE_DIR` overrides the disposable SDK cache directory.

## Controller

| Request | Result |
| --- | --- |
| `POST /submissions` | Accept a document and return its submission number, translation number, and account. |
| `GET /submissions/{submissionNumber}` | Read submission progress, including whether admission was deferred. This also accepts a retry number. |
| `GET /translations/{translationNumber}` | Read progress before dispatch and the latest translation run, vendor result, or failure after dispatch. |
| `POST /translations/{translationNumber}/stop` | Record a stop request on the current translation run. |
| `POST /translations/{translationNumber}/retry` | Reoffer a failed or stopped translation to the same account. Returns a retry number and keeps the translation number. |
| `GET /accounts` | Read all four account states and their waiting and running counts. |
| `GET /accounts/{account}` | Read one account and its counts. |
| `POST /accounts/{account}/close` | Close intake and let occupied slots drain. |

```sh
curl -fsS http://127.0.0.1:8080/submissions \
  -H 'Content-Type: application/json' \
  -d '{"customerId":"customer-42","documentName":"agreement.pdf","targetLanguage":"de"}'
```

## Workflow and operating choices

- The deployed account names are assumed to be `account-1` through `account-4`. A fixed SHA-256 mapping pins each customer ID to one account.
- A submission is acknowledged after Dex durably accepts it. Its Flow reoffers it on a Dex Timer when the account is full, busy, or draining. The submission remains responsible until the translation starts.
- The account serializes admission, dispatch, close, and slot release through one Dex state lock. It admits up to 500 waiting documents in FIFO order and reserves up to 25 running slots. The running count includes reservations from dispatch through terminal reconciliation.
- Closing intake immediately stops new slot reservations. Previously reserved slots drain. The close returns the queued documents to their durable submissions, which can reoffer them after shutdown. An offer after shutdown, including a reoffer, can open the account again.
- Each translation is a top-level Dex Flow keyed by its translation number. Both worker retries and operator retries send that number as the vendor idempotency key. A vendor attempt has time to run for six hours, including an allowance for HTTP and Dex overhead.
- The vendor exposes only a translate endpoint. A stop recorded before the translation is authorized skips the vendor call. An already authorized translation enters `stopping` and holds its slot until the in-flight work is safe to release. An operator can retry after it reaches `stopped` or `failed`.
- Completed submission and translation records can be read for the Dex Server's closed-run retention window. The default local Dex Server keeps them for seven days. Open intake and translation runs have no calendar expiration.
