# Climbing gym directory and check-ins

A `GymFlow` run owns one gym's entire directory and check-in log. Opening a gym starts an empty run. Its lifecycle Step waits for a closure request and completes the run. Reopening the same gym starts a new, empty run. The controller takes a pinned run handle, so old staff requests and page cursors cannot switch to the new run.

The directory is a Dex AttributeMap with one member per canonical card number. The controller loads and locks just that card's instance for registration or a field patch. A lookup reads just that instance. Member writes on different cards use different locks. Edits on one card merge against the most recently committed record, or Dex returns a lock conflict for the caller to retry.

Check-ins append under a separate log lock. Each append commits its sequence and timestamp with its entry. A chunk seals at 100 entries and becomes immutable. Page requests read the head and live chunk together, plus up to two sealed chunks when needed. The exclusive sequence cursor is pinned to the gym run. Even the initial page returns a cursor that can reread the same page after new check-ins.

All records live in Dex. The supplied local server settings raise the active-state budget to 4 GiB per run, above the standard 64 MiB default. This accommodates 300,000 bounded-size records and millions of check-ins. Provision disk for active state and server history separately.

## Assumptions

- Card numbers are case-insensitive and whitespace is ignored throughout. They stay fixed after registration. A normalized card number takes up to 64 UTF-8 bytes, a name 256, and a tier 64. Tiers are gym-defined text and waivers use `YYYY-MM-DD`.
- A check-in records the supplied card even if it has no member record. The Worker assigns UTC time at append, with the sequence breaking ties and the previous timestamp bounding clock regressions.
- Closure ends ordinary staff access to that run. Dex retains closed state according to its server retention policy.
- Reuse the same optional request ID for retries of the same write. Dex remembers recent request IDs per run. A lock conflict can be retried, while a transport error can leave the outcome unknown. Keep one ID per logical action and do not replay old check-ins after the server's request-ID window has expired.

## Run locally

Use Python 3.11 or newer and a local Dex Server that supports protocol 7. The application was verified with `dexcli` 1.48.1 and server-zd 0.1.37.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install .
```

On free local ports, start Dex with the included capacity settings.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .dex-gym-state \
  --server-log-folder .dex-gym-logs --zd-config dex-server.yaml \
  --open=false --connectors-mcp=false
```

Run the installed controller demo in another terminal.

```sh
.venv/bin/gym-demo --address 127.0.0.1:18801
```

Use `run_controller(address, cache_directory)` as an async context manager in Python. It starts a Worker and yields a `GymController` with methods to open a gym, read its status, register, look up, and update members, record and page through check-ins, and close the gym. Save the `GymRun` returned by `open_gym` to use the same directory and log in a later controller session. Pass `page.next_cursor` to move back or `page.cursor` to reread the same page. Start without a cursor to refresh to the latest entries.

The FDG analyzer reports a static lock warning on member writes. The controller supplies the exact card lock and load at invocation time, which the analyzer cannot see.
