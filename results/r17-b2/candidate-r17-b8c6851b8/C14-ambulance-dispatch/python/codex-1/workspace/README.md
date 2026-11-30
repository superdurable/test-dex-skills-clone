# Ambulance dispatch

One Dex Flow owns each incident. The incident number identifies the Flow and a repeat submission of the same incident and address attaches to the existing run.

- Three geocoding Steps run in parallel. The first successful result in Dex commit order supplies the location. The selector cancels the remaining lookups, including pending retries. Each provider gets up to three attempts. The Flow fails if all three are exhausted.
- The directory identifies the five stations. Each gets a parallel roster request. The first two successful offers in Dex commit order are saved together, the remaining requests are canceled, and the selected offers are passed to two independent dispatch Steps. Cancellation propagates to the awaiting HTTP calls and closes their connections.
- Dispatch retries use a stable reference for each incident and crew. A confirmation is stored as soon as each dispatch succeeds. The Flow completes after both confirm. If one exhausts its retries, the other can still finish, and the Flow reports the unconfirmed outcome while retaining any confirmation.

## Install and run

Install with Python 3.11 or newer.

```sh
python -m pip install .
```

Point the controller and worker at the same running Dex server using
`DEX_SERVER_ADDRESS` (defaults to `127.0.0.1:8801`). The worker reads the
provided service URL from `DEX_TEST_SERVICES_URL` at startup. Run the
worker in a terminal and wait for its readiness message.

```sh
ambulance-dispatch worker
```

Submit and inspect an incident from another terminal. Submission is the only
manual action. Dex advances the incident automatically.

```sh
ambulance-dispatch start INC-1001 "12 Harbor Street"
ambulance-dispatch status INC-1001
ambulance-dispatch wait INC-1001 --timeout 60
```

Both reads print JSON with the phase, selected location and provider, selected
crew offers, and confirmed dispatches with their receipt numbers. `wait`
returns the final state when the run closes. It exits with code 2 if the wait
expires. The run can still be read by incident number.

## Assumptions

- Incident numbers are unique and their submitted addresses are immutable.
  Submitting a different address under an existing incident number is rejected.
- Each station offers its own crew. When replies arrive close together, Dex
  channel commit order determines the winners. Cancellation is sent in the same
  decision that commits the selection.
- Each roster request gets up to two attempts for transport or service errors.
  Each dispatch gets up to eight attempts. A dispatch without a confirmed
  receipt remains visible as an unconfirmed outcome.
