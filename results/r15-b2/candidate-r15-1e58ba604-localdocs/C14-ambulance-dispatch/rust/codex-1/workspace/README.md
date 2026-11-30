# Ambulance dispatch

The Rust controller starts one Dex flow per incident number. The address is supplied at start and dispatch proceeds automatically. The controller can read the incident at any time and can wait for a terminal result.

Dex runs three lookup steps in parallel, each with an independent retry budget. The first committed location wins. Its selecting step stores the location and provider and cancels outstanding lookups in the same decision. The directory supplies five distinct stations. Dex requests crews in parallel and selects exactly the first two successfully reported offers in channel order, regardless of their arrival estimates. Selection stores both offers and cancels outstanding crew requests in the decision that starts both dispatch steps. The HTTP adapter drops a request when Dex cancels its attempt, which closes the connection.

Each dispatch step retries with its original incident-and-crew reference, including when an acknowledgment could have been lost. The steps store confirmations individually. The flow waits for both outcomes. An exhausted dispatch is recorded as unconfirmed and fails the flow after the other dispatch has settled.

## Run

Build with Rust 1.97 or newer and Cargo. The project pins the released `dex-sdk` 1.45.8 from crates.io.

```sh
cargo build --locked
export DEX_SERVER_ADDRESS=127.0.0.1:8801
# DEX_TEST_SERVICES_URL is supplied by the environment.
./target/debug/ambulance-dispatch worker
```

Point `DEX_SERVER_ADDRESS` at a running Dex gRPC server. Run one worker in the foreground. In another terminal, using the same Dex address:

```sh
./target/debug/ambulance-dispatch start INC-42 "12 Harbor Street"
./target/debug/ambulance-dispatch status INC-42
./target/debug/ambulance-dispatch wait INC-42 --seconds 1800
```

`start` prints the flow and run IDs. `status` and `wait` print JSON containing the original address, the chosen coordinates and provider, and the selected crews with their arrival estimates and dispatch status. A confirmed dispatch includes the service's dispatch number and reference. A null dispatch outcome means the worker has yet to record a result. `wait` returns a nonzero exit code on a failed incident or an expired wait. Expiring the wait leaves the incident running. After an ambiguous start response, use `status` with the same incident number to find the run.

## Assumptions

- Incident numbers uniquely identify incidents. Dex rejects a second start for the same incident number, including after completion while the run is retained.
- Opening the incident is the only action that changes state. Crew selection and dispatch require no operator approval.
- The first result is the first successful report committed to the flow. The crew request phase uses the first two committed offers from distinct stations. Each station offers a distinct crew ID.
- Each geocoder and each station gets up to three attempts. Location and crew request timeouts allow five seconds of transport margin beyond the service contract. Dispatch attempts use the same reference throughout a 15-minute retry budget. If that budget expires, an unconfirmed outcome means the dispatch service may already have sent the crew.
- All geocoders failing or too few reachable stations fails the incident with a reason.

## Check

```sh
mkdir -p .verify &&
cargo fmt --check &&
cargo clippy --locked --all-targets -- -D warnings &&
cargo build --locked &&
dexcli visualize src/incident.rs --language rust --json --out .verify/ambulance &&
jq -e '.valid == true' .verify/ambulance.json
```
