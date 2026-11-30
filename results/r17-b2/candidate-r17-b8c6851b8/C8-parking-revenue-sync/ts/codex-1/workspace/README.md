# Parking treasury sync

A Dex Flow represents one uniquely identified agreement. Its durable Timer
dispatches numbered exports at fixed deadlines. The two actions on the next
slot replace its Timer atomically and start a fresh six-hour cadence. Each
export independently reads its meter period, books with a deterministic
reference, and records success or a failure awaiting an operator. A retry uses
the saved amount and original reference when the takings were already read.
An agreement closes when every slot has been booked or skipped.

The controller is a trusted operator CLI. The Worker calls the supplied meter
and ledger HTTP APIs directly. Dex stores schedule, progress, and unresolved
failures.

## Run

Use Node.js 22.18 or newer. The project pins the released
`@superdurable/dex` SDK at 1.45.17. It was verified with dexcli 1.48.1.

```sh
npm ci
npm run build
export DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801
# Set DEX_TEST_SERVICES_URL to the base URL of the provided services.
npm run worker
```

Use the address of your Dex server. Run one Worker before starting agreements.
In another terminal with the same Dex server address, run the controller
commands as needed. Each prints JSON.

```sh
npm run control -- start city-meters 360
npm run control -- state city-meters
npm run control -- run-next city-meters
npm run control -- skip-next city-meters
npm run control -- retry-failed city-meters 12
npm run control -- skip-failed city-meters 14
```

Use a unique agreement ID for each new agreement. Repeating `start` with the
same agreement ID and count returns the same run while Dex retains it. Supply
`--request-id ID` on an operator action and reuse that ID with the same command
if its outcome is unknown. Dex deduplicates recent requests by ID. A rejected
action exits with code 2 and a JSON reason. A CLI or Dex error exits with code 1.

## Schedule and recovery

- Export 1 is due six hours after Dex starts the agreement. A scheduled
  dispatch advances the previous deadline by six hours. Run-next and
  skip-next consume a numbered slot and reset the schedule from the time Dex
  handles the action. If the Timer and an action race, the first to claim
  the slot under the Dex lock consumes it.
- Meter periods follow the service's agreement ID and export number.
  Skipping a slot omits that period from the ledger. Its takings do not roll
  into another slot.
- The ledger deduplicates bookings by the stable reference
  `parking:<URL-encoded agreement ID>:<export number>`. Each booking attempt
  allows more than two hours for the documented two-hour service response.
  A manual retry starts a fresh group of up to three attempts.
- The state command lists pending decisions by export number with the last
  error. `done` counts booked and skipped slots. The agreement stays open
  when its last slot has been issued and some exports still need a decision.
- An HTTP 422 response confirms the booking was rejected. After an ambiguous
  transport failure, a skip stops further attempts and cannot undo a booking
  the ledger already accepted. A retry uses the same reference and can
  retrieve any already-accepted booking.

`npm run typecheck` checks the TypeScript. `npm run visualize --silent`
renders the Dex Flow Definition Graph as JSON and exits nonzero on blocking
diagnostics.
