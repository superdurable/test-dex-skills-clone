# Climbing gym directory and check-in log

A gym enrollment owns one long-lived Dex `GymFlow`. Opening the gym starts the
Flow with an empty directory and log. Closing the gym commits an admission
cutoff and signals its waiting Step to complete the Flow. Dex retains the
closed run according to its server retention settings.

- The directory is an AttributeMap keyed by canonical card number. Member
  updates lock and load exactly that card, then apply the supplied fields.
- The log stores 100 check-ins per chunk. Appends serialize on a log-specific
  lock and seal each full chunk in the same commit as the append. A page cursor
  anchors the page to an append sequence and gym enrollment.
- Business state is stored in Dex. The Worker needs only the SDK's disposable
  local BlobCache.

## Run locally

Build with Go 1.26.5 and run against a compatible Dex Server. The module pins
the released Dex Go SDK to `v1.45.16` and BlobCache to `v0.1.2`. For a local
stack, select two free ports and use a fresh state directory. The example uses
18801 and 18802.

```sh
mkdir -p .local
go build -o .local/gymctl ./cmd/gymctl
dexcli dev -dex-port 18801 -web-port 18802 -zd-data-dir .local/gym-dex \
  -zd-config dex-dev.yaml -open=false -connectors-mcp=false
```

After Dex prints `Dex development environment is ready`, start the Worker in
another terminal. Wait for
`Gym Worker ready` before issuing commands.

```sh
.local/gymctl -address 127.0.0.1:18801 worker
```

Use the controller from another terminal. Successful commands print JSON.

```sh
ctl() { .local/gymctl -address 127.0.0.1:18801 "$@"; }
ctl -request-id north-opening open north
ctl register north '{"card_number":" abc-12345 ","name":"Avery Chen","tier":"standard","waiver_date":"2026-11-28","belay_certified":true}'
ctl member north 'ABC-12345'
ctl update north 'abc-12345' '{"tier":"student","belay_certified":false}'
ctl -request-id desk-2-visit-001 check-in north 'ABC-12345'
ctl log north
ctl status north
ctl -request-id north-closure close north
```

Pass the returned `cursor` to `ctl log north CURSOR` to reopen the same page.
Pass `next_cursor` for the next older page. Calling `log` without a cursor
takes a fresh view of the newest entries. Each page contains up to 100 entries.
The Worker assigns UTC check-in times and orders ties by append sequence.

## Contracts and capacity

- Gym IDs identify enrollments. Use a new ID if a gym rejoins. Cards use up to
  32 ASCII letters, digits or hyphens after whitespace removal and
  uppercasing. Registration rejects a duplicate card in the same gym. A
  check-in requires a registered card in the same gym.
- A blank waiver date represents an unsigned waiver. Dates use `YYYY-MM-DD`.
  The name and tier are free text capped at 160 and 40 UTF-8 bytes.
- A same-card lock conflict returns a retryable error. Retry the same patch
  after the other edit finishes. Patches preserve omitted fields. Appends
  retry contention on the log lock within the command deadline.
- Use a unique `-request-id` for each operation you may need to resubmit after
  a lost response. Reuse that ID with the same command and arguments. Dex
  retains a bounded recent window of mutation IDs, 1,000 by default.
- Closing stops new operations and waits for the Flow to complete. Operations
  already admitted can finish. The controller continues to expose status while
  Dex retains the closed run.
- Apply the supplied 2 GiB active-state budget before opening gyms. The target
  is 300,000 members and at least 10 million check-ins per gym based on the
  bounded record sizes and 100-entry chunks. The configured limit applies per
  run and the deployment needs enough disk for state and Dex history. Member
  read and write requests address one member instance. A log page reads at
  most two sealed chunks and the bounded tail. The code keeps all check-ins
  for the active enrollment.
