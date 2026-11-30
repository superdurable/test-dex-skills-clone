# Ambulance dispatch

Each incident number identifies one Dex Flow. The dispatcher's only write action is starting the incident with the caller's free-text address. The remaining actions are automatic. The Rust command-line controller starts incidents, reads committed state, and can wait for a terminal result.

- **Locate the address.** Three independent lookup Steps run in parallel. The first successful reply committed to Dex selects the location and cancels outstanding lookups. Each provider gets three attempts. Exhausting all three providers fails the incident.
- **Request crews.** The directory must return five distinct stations. One Step per station opens a crew request. The first two replies committed to Dex select the crews and cancel outstanding requests. Four exhausted stations make the target unreachable and fail the incident.
- **Dispatch crews.** Two independent Steps dispatch the selected crews. Each attempt derives the same reference from the incident number and crew ID. Dex stores each confirmed receipt as it arrives. If either crew's dispatch cannot be confirmed after retries, the incident fails with the available receipts intact and the uncertain dispatch identified.

## Run

Use Rust 1.97 or newer and a Dex server compatible with the released `dex-sdk` 1.45.8. The commands below use the supplied `DEX_TEST_SERVICES_URL` from the environment. The Worker reads it at startup. Run the commands from this directory.

```sh
cargo build --locked
export DEX_SERVER_ADDRESS=127.0.0.1:8801
./target/debug/ambulance-dispatch worker
```

Set `DEX_SERVER_ADDRESS` to the address of your Dex server. If you need a local server, choose free ports and run `dexcli dev` in a separate terminal with its own state directory. For the example below, set `DEX_SERVER_ADDRESS=127.0.0.1:8811` in both the Worker and controller terminals.

```sh
dexcli dev --dex-port 8811 --web-port 8812 \
  --zd-data-dir "$PWD/.dispatch-dev/local-state" \
  --server-log-folder "$PWD/.dispatch-dev/local-logs" \
  --connectors-mcp=false --open=false
```

After the Worker reports ready, use the controller in another terminal with the same environment. Quote the free-text address so it is passed as one argument.

```sh
./target/debug/ambulance-dispatch start INC-1042 "12 Harbor Street"
./target/debug/ambulance-dispatch state INC-1042
./target/debug/ambulance-dispatch wait INC-1042 1200
```

`start` returns the Flow ID and run ID. Repeating the same incident and address returns the existing run while Dex retains it. A different address for the same incident is a conflict. `state` returns the current phase, chosen location and provider, selected crews and arrival estimates, confirmed dispatch receipts, and any workflow failure. `wait` prints the same state after a terminal outcome. Its timeout limits only the controller's wait.

The workflow assumes incident numbers are unique and crew IDs are stable and unique across stations. Dex orders replies by durable commit order, which can determine the winner when replies arrive close together. When selection commits, Dex cancels the remaining Steps and the Worker drops their pending HTTP requests on receiving cancellation. The dispatch service replays the original receipt when a call is repeated with the same reference.

## Check

```sh
cargo fmt --check &&
cargo clippy --locked --all-targets -- -D warnings &&
cargo build --locked &&
mkdir -p .dispatch-dev/definitions &&
dexcli visualize src/flow.rs --flow AmbulanceIncident --json --out .dispatch-dev/definitions/ambulance &&
python3 -c 'import json; assert json.load(open(".dispatch-dev/definitions/ambulance.json"))["valid"]'
```
