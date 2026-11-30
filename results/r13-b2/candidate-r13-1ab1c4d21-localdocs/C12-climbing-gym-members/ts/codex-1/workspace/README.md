# Climbing gym directory and check-ins

One long-lived `GymFlow` owns each gym's directory and log. Joining starts the
run and leaving requests its durable completion. Each member is a separate
AttributeMap instance keyed by the normalized card number. Registration and
patches load and lock that exact instance. The log uses a separate append lock
and immutable 100-entry chunks, and the controller pages backward from a
run-specific cursor.

The controller is a trusted front-desk client. It records every submitted
check-in for a well-formed card, including cards that are missing from the
directory. Check-in time is assigned on append in UTC. A gym ID identifies
one enrollment. A returning gym uses a new enrollment ID. Closed runs are
readable for audit while Dex retains them. The directory and log expire
with the run.

## Run locally

Use Node.js 24 and a `dexcli` whose server is compatible with the pinned
`@superdurable/dex` SDK. Install and build from this directory.

```sh
npm ci
npm run build
npm run visualize
```

Start an isolated Dex development server in one terminal. Pick unused loopback
ports and a fresh state directory for a new instance. Keep the same state
directory when restarting that instance.

```sh
mkdir -p .local
echo "$$" > .local/dexcli.pid
exec dexcli dev --dex-port 50574 --web-port 50575 \
  --zd-data-dir "$PWD/.local/dex-state" --zd-config "$PWD/dex-dev.yaml" \
  --server-log-folder "$PWD/.local/server-logs" \
  --flow-rendering-dir "$PWD/.local/definitions" \
  --connector-config-dir "$PWD/.local/connectors" --open=false --connectors-mcp=false
```

In a second terminal, start the Worker. Use the gRPC port selected above.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:50574
echo "$$" > .local/worker.pid
exec node dist/cli.js worker
```

Once the Worker reports ready, run front-desk commands in another terminal.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:50574
npm run gym -- join north
npm run gym -- status north
npm run gym -- register north ' abc-12345 ' \
  '{"name":"Sam Rivera","membershipTier":"standard","waiverSignedOn":"2026-11-27","belayCertified":false}'
npm run gym -- lookup north ABC-12345
npm run gym -- update north abc-12345 '{"belayCertified":true}'
npm run gym -- check-in north ABC-12345
npm run gym -- check-ins north
npm run gym -- leave north
```

`check-ins` without a cursor starts at the newest committed check-in. Pass the
returned `cursor` to read that same page again, or pass `nextCursor` to read
the next older page. Pages contain up to 100 entries in descending append order.
Entries with the same millisecond timestamp follow that same order.

The controller removes all whitespace from card numbers and uppercases them.
Cards accept ASCII letters, digits and hyphens. Waiver dates are calendar dates
in `YYYY-MM-DD`. Updates patch only supplied fields. If a member write reports
`RpcLockConflictError`, retry that edit. Join, register, update and check-in
accept optional request IDs for retrying a logical operation. Reuse the same ID
and arguments after an uncertain response. For writes, Dex deduplicates replay
within its retained request-ID window.

Stop the processes you started by signaling their recorded PIDs. Stop the
Worker before the dev stack so outstanding handlers can drain.

```sh
kill -TERM "$(cat .local/worker.pid)"
kill -TERM "$(cat .local/dexcli.pid)"
```

## Capacity and verification

Use the supplied 2 GiB per-run state budget when starting gyms at the requested
scale. Dex fixes the budget when a run starts. The directory reads one exact map
instance per card. A check-in append reads and rewrites only the current chunk.
A page read loads the tail and at most two numbered chunks. Completed chunks
remain in Dex for the lifetime of the run. Monitor the per-run budget as a gym's
log grows.

The build and Flow graph passed. The application was exercised against an
isolated `dexcli dev` stack through the typed controller and the CLI. The
runtime check covered two gym runs, simultaneous writes on different cards,
overlapping writes on one card with conflict retry, 206 check-ins across
multiple chunk boundaries, cursor replay after appends, and gym closure.
Capacity was sized from bounded record and chunk sizes. A full-volume load
test was outside this verification run.
