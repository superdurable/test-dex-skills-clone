# Translation service

A submission Flow is the durable receipt. It starts one independently addressable
translation Flow and returns the translation number. The translation Flow owns
the document and offers each attempt to its customer's account. A full or
closing account refuses the offer. A Dex Timer schedules another offer, with
no deadline on deferred submissions.

Each account has one active intake run at a time. The run owns a FIFO queue
of at most 500 tickets and up to 25 reserved slots. Admission, reservation,
withdrawal, release and the close gate share one Dex Attribute lock. A
reservation is the logical start of a translation. A reserved translation
keeps its slot until it settles, including during stopping or recovery.
Closing returns queued tickets to their translation Flows, which still own
the documents. The intake run ends when the last reserved slot settles.
The next offer opens a new run, including a re-offer of a deferred document.

A translation number is also the vendor reference. It stays the same across
worker recovery and operator retries. The vendor API has no cancellation
endpoint. Stopping a queued translation withdraws its ticket. Stopping a
reserved translation requests a stop and waits for the in-flight vendor work
to settle. The controller can retry a stopped or failed translation through
the same account. If transport errors exhaust automatic retries and the
vendor outcome is unknown, the slot stays reserved for another six hours
before the attempt becomes eligible for an operator retry.

## Run

Install with `python -m pip install .`. Point `DEX_SERVER_ADDRESS` at your
Dex Server, for example `127.0.0.1:8801`. Set `DEX_TEST_SERVICES_URL` in the
worker environment to the provided vendor base URL. Run the worker in one
terminal and the other commands in another.

```sh
translations worker
translations submit customer-123 contract.pdf de
translations submission S-<uuid>
translations translation T-<uuid>
translations stop T-<uuid>
translations retry T-<uuid>
translations accounts
translations account account-1
translations close-account account-1
```

Both receipt and translation lookup return JSON. The submission command
returns the two numbers immediately after Dex accepts the receipt. Specify
`--submission-number S-<32 lowercase hex digits>` to reuse the same number
and payload after an uncertain submit response. Stop and retry accept
`--request-id` to deduplicate a repeated controller call.

Accounts are named `account-1` through `account-4`. SHA-256 of the customer
ID selects the account independently of workers or restarts. Waiting counts
only include tickets held by the account, and running counts include
reservations and work whose vendor outcome is still uncertain. Completed
lookups are available for the Dex Server's configured closed-run retention.
`TRANSLATION_POLL_SECONDS` sets the work reconciliation interval and defaults
to 5 seconds.

Render and validate all three Flow definitions with `dexcli`.

```sh
for flow in Submission Translation AccountIntake; do
  dexcli visualize translation_service/workflows.py --flow "$flow" --json --lint app > /dev/null || exit 1
done
```
