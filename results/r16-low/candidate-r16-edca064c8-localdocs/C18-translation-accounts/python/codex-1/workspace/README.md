# Translation service

A submission is acknowledged as soon as Dex stores its delivery Flow. That Flow offers the document to its customer's account and uses durable timers to retry refusal. The account owns an accepted FIFO entry until it reserves a running slot, then starts a top-level Translation Flow under the translation number. The account monitors that run's terminal state before releasing the slot. An operator retry creates another delivery through the same account under the same translation number and vendor reference.

Each account has one long-lived Dex Flow. Its current intake moves from open to draining to closed. Closing blocks new reservations and preserves the FIFO. Once the last reservation clears, the closed account has no scheduled work. The next fresh offer reopens it, including an automatic reoffer of a previously refused document.

## Install and run

Use Python 3.11 or newer and a running Dex Server. Install the project, then start the Worker in a terminal.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install .
export DEX_ADDRESS=127.0.0.1:8801
translations worker
```

Set `DEX_ADDRESS` to the server's gRPC address. The Worker reads `DEX_TEST_SERVICES_URL` from the environment and uses the vendor contract in [SERVICES.md](SERVICES.md). A Worker restart connects to the same Dex state. Run controller commands in another terminal with the same Dex address.

```sh
translations submit customer-17 contract.pdf fr
translations accounts
translations accounts account-1
translations close account-1
translations submission "$SUBMISSION_NUMBER"
translations translation "$TRANSLATION_NUMBER"
translations stop "$TRANSLATION_NUMBER"
translations retry "$TRANSLATION_NUMBER"
```

Submit returns the submission number, translation number, and assigned account. Use those returned numbers for the two shell variables above. Translation lookup shows whether the document is awaiting admission, waiting for a slot, or running under its own Dex run. A stop applies to a started job. Retry queues a failed or stopped job and keeps its translation number. Repeating the retry command for the same failed run creates one retry delivery.

## Operating assumptions

- The four vendor account strings are `account-1` through `account-4`. The SHA-256 routing rule and account ordering stay fixed so customer glossaries remain on the same account.
- The running count includes committed reservations, including a translation starting or settling a vendor call. Admission and close share one Dex lock, so closing intake prevents further reservations. A fresh offer after the drain reopens intake and sends previously accepted documents first.
- The vendor exposes no cancellation endpoint. Stop suppresses further attempts and reports `stopping` while an existing call settles. If a call's outcome is uncertain, the account retains its slot through the six-hour vendor completion window. An operator retry uses the same idempotency reference to recover the result or finish the same vendor translation.
- Active work stays in Dex until it is accepted or finishes. Historical lookup and retry of terminal runs follow the Dex Server's closed-run retention setting.
