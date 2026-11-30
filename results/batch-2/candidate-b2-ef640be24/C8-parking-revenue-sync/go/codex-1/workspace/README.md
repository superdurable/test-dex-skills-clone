# Parking agreement prototype

This is an incomplete implementation, not a production-ready ledger integration.
It uses Dex Go SDK v1.45.16 and a single AgreementFlow. The controller starts an
agreement, submits immediate and skip actions, decides each failed export, and
reads state. A successful export uses a stable reference derived from the Flow ID
and export number. The scheduler and booking branches are separate. A booking
attempt is limited to two hours and retried at most three times; failures go to
an export-keyed recovery channel. A short shared lock protects progress and
failure decisions, and is not held during the booking call.

Important remaining gaps:

* The six-hour timer is armed when the next wait is registered, not at a
  durably recorded start or operator-action timestamp. Worker or server delay
  between an event and the next wait can shift the rhythm. The sample must not
  be used where the exact stated schedule is required.
* The fixed takings function returns 10,000 minor units for every export. The
  Flow does not record the boundaries of each collection period, so replacing
  the stub with a real meter query would not yet implement the requested sums.
* The fixed booking function has no persistent ledger or idempotency behavior;
  it is a stub. A real adapter must honor the reference, preserve the amount
  across retries, and reconcile uncertain outcomes before permitting a skip.
* Failure recovery was exercised with a simulated rejection and skip, but a
  successful operator retry and simultaneous/racing actions have not been
  verified. Actions acknowledge queueing, not completion. Supply authorization
  and replay-safe command identities before exposing this controller remotely.

## Run locally

Start `dexcli dev --open=false --connectors-mcp=false` and use the server address
it prints. In a second terminal run:

```sh
export DEX_ADDRESS=127.0.0.1:8801 # replace with the printed Dex Server address
go run ./cmd/parking serve
```

In another terminal use the same `DEX_ADDRESS`:

```sh
go run ./cmd/parking start agreement-1 360
go run ./cmd/parking now agreement-1
go run ./cmd/parking skip-next agreement-1
go run ./cmd/parking state agreement-1
go run ./cmd/parking retry agreement-1 1
go run ./cmd/parking skip-failed agreement-1 1
```

For a fixed simulated ledger rejection of export 1, start the worker with
`PARKING_REJECT_EXPORT=1`. Restart it without that variable to simulate a fix.
The command calls have 30-second deadlines. Accepted actions run asynchronously;
read state again to see the result. `Done` counts booked or skipped exports,
while `Issued` counts elapsed or explicitly triggered/skipped slots.
