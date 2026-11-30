# Ambulance dispatch

One Dex Flow owns each incident. The controller starts the automated dispatch
process and reads its committed state. Opening an incident is the only
dispatcher action in the brief.

1. **Locate address** races Atlas Geo, Beacon Maps and Compass Locate. Each
   provider gets up to three attempts, with one- and two-second pauses. The
   first successful result closes the other connections and is committed.
2. **Find nearest stations** commits the directory's five station IDs.
3. **Request crews** opens the five requests together. The first two responses
   with distinct crews are committed. The other connections are closed as
   soon as the second response is selected.
4. **Dispatch crew** runs one Dex Step per selected crew. Each confirmation
   is committed independently. Dex retries reuse a reference derived from
   the incident number and crew ID. Exhausted retries produce an unconfirmed
   outcome and the Flow fails after both crews' outcomes are recorded.

Each network race runs inside a single Dex Step so it can close losing
connections before the next Dex commit. A Worker failure before that commit
can reopen those requests. Dispatch starts only after the selection commits.

## Run

Use Rust 1.97 or later, a C toolchain for the Rust TLS dependency, and a
running Dex Server. This project was verified with `dex-sdk` 1.45.9 and
`dexcli` 1.48.1. Build and run from this directory. The Worker makes outbound
connections to Dex and the provided HTTP services.

```sh
cargo build --locked --release
export DEX_SERVER_ADDRESS=127.0.0.1:8801  # use your Dex Server's gRPC address
# DEX_TEST_SERVICES_URL must point to the provided services.
./target/release/ambulance-dispatch worker
```

In another terminal with the same environment, start an incident and check its state.

```sh
./target/release/ambulance-dispatch start INC-1042 '12 Harbor Street'
./target/release/ambulance-dispatch state INC-1042
./target/release/ambulance-dispatch wait INC-1042 900
```

All three controller commands print JSON. `state` returns immediately; `wait`
returns terminal state or a command error if its deadline expires. The
location includes the winning provider, and each selected crew includes its
station, arrival estimate and dispatch outcome. A null dispatch outcome means
confirmation is pending. Read state again to see later commits. Repeating an
identical start returns the same retained run ID. A different address for an
existing incident number is rejected.

Run `make check` to check formatting, lint the Rust project, validate the Dex
Flow graph and build the release binary.

## Assumptions

- Incident numbers are unique business identifiers and are not reassigned.
- Two distinct crews are required. A station request that fails can be
  bypassed if two of the remaining stations answer. Fewer than two usable
  replies leaves the incident failed without dispatching a single crew.
- If every geocoder fails, the incident fails before station lookup.
- Dispatch confirmation is attempted up to eight times per crew. A crew whose
  dispatch remains unconfirmed may already be on its way. Its stable
  reference is retained for reconciliation.
- Readable incident history follows the Dex Server's run-retention settings.
