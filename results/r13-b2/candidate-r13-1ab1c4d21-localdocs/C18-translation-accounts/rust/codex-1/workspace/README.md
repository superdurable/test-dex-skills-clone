# Document translation

This Rust application uses Dex to persist submissions, translation jobs, and the four vendor accounts. The controller is a CLI.

- **Submission** has its own customer-facing number. Its first Step repeatedly starts the independently addressable translation job using a deterministic translation number and start request ID. The submission completes after that durable handoff.
- **Translation** owns its document, attempt number, stop request, and outcome. It waits on durable timers when its account cannot admit it. It calls the vendor only after getting a slot, commits the vendor outcome, releases the slot, and records the final state. A retry starts another attempt under the same translation number. The job remains addressable between attempts.
- **Vendor account** has one stable Flow ID and a bounded FIFO waiting list. Locked RPCs serialize offers, grants, releases, and close. Close changes intake to draining, then closed when the last permit is released. The account record and its waiting list persist through closure. A fresh offer to a closed account reopens it. Previously queued documents stay parked until reopening.
- A permit counts as running from its durable grant through release. A stop skips work that has not passed the vendor Step's dispatch check. Once the request is in flight, the vendor contract provides no cancellation endpoint. The job records the stop request immediately, keeps its permit through settlement, and then reports stopped. Retries use the original vendor reference and can recover the original result.

## Run

Build with Rust 1.97 or newer and the released `dex-sdk` 1.45.8. Point the worker and CLI at the same Dex Server. The worker reads the supplied vendor URL from `DEX_TEST_SERVICES_URL` at startup.

```sh
cargo build --locked
export DEX_SERVER_ADDRESS=127.0.0.1:8801
target/debug/translation-service worker
```

Run the following from another shell with the same Dex address. Each operation prints JSON. The controller also accepts `--dex-address`.

| Operation | Command after `target/debug/translation-service` |
| --- | --- |
| Accept a document | `submit CUSTOMER_ID DOCUMENT_NAME TARGET_LANGUAGE` |
| Look up a submission | `submission S-…` |
| Look up a translation | `translation T-…` |
| Request a stop | `stop T-…` |
| Retry a failed or stopped job | `retry T-…` |
| Read all four account states and counts | `accounts` |
| Close an account's current intake | `close account-1` |

The submission receipt comes back once Dex accepts it. The translation becomes available after the worker completes the handoff. The four account names are `account-1` through `account-4`. The assignment uses FNV-1a over the customer ID and a fixed account order. Keep the mapping and the account names stable so glossaries continue to apply.

Full accounts refuse excess offers. Their translations show `account_full` while Dex holds the document and retries admission automatically. Offers made during draining also retry, and an offer received after shutdown can reopen intake. The waiting count includes only documents accepted into the account's bounded list. The running count includes permits held for vendor calls whose outcome is still unknown. If retries cannot establish the vendor outcome, the job waits out the vendor's six-hour response window before releasing that permit and becoming eligible for operator retry.

Reuse the Dex state directory when restarting a local server. Stop and restart the worker independently of Dex. The controller is intended for callers already trusted to operate this service.

Run `./check.sh` to verify formatting, lint and build the application, and render its Dex Flow definitions into `.local/definitions`.
