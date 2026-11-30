# Gym directory and check-ins

A Go Dex application. Each gym is one `GymFlow`, started when it joins and completed when it leaves. Its Attributes, member partitions, log chunks, and Channels belong to that run. No external services are required. This is a local controller, not a UI or an authenticated network API. The caller is a trusted staff boundary.

## Run

Requires Go 1.24+, `dexcli` compatible with SDK v1.45.16, and a Dex server. From this directory:

```sh
go mod download
dexcli visualize gym/flow.go --schema-version 2.0 --json --out definitions/gym
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
```

In another terminal, use the server address printed by `dexcli dev`:

```sh
go run ./cmd/gym -server 127.0.0.1:8801
```

The controller reads one JSON object per line and emits one JSON result or error per line. For example:

```json
{"action":"open","gym":"gym-1","request":"join-gym-1"}
{"action":"change","gym":"gym-1","member":{"card":" abc-12345 ","expectedVersion":0,"name":"Alex","tier":"annual","waiverDate":"2026-01-02","belayCertified":true}}
{"action":"member","gym":"gym-1","card":"ABC-12345"}
{"action":"change","gym":"gym-1","member":{"card":"abc-12345","expectedVersion":1,"tier":"monthly"}}
{"action":"checkin","gym":"gym-1","checkIn":{"card":"abc-12345","time":"2026-11-24T12:00:00Z"}}
{"action":"page","gym":"gym-1"}
{"action":"page","gym":"gym-1","token":"1"}
{"action":"close","gym":"gym-1"}
```

`open` uses the gym ID as Flow ID and the caller's stable, nonempty request ID to retry the same start. IDs cannot be reused after closure. All initial member fields are required; later changes are patches. Use the last returned `version` as `expectedVersion`; a conflict returns the current record, so reread and reapply the intended patch. Dex may instead return an RPC lock conflict, which the caller can retry. Card identifiers are trimmed, uppercased ASCII letters/digits/hyphens; embedded spaces are invalid. Waiver dates use `YYYY-MM-DD`; check-in times use RFC3339 with a timezone.

A check-in response means the event was durably queued, not necessarily that its log entry is already visible. It is processed by the single log-writing Step. The caller supplies its event time. Log ordering is the order in which accepted check-ins are consumed, newest first; this assumes front desks submit events in the desired log order. Each call represents a new check-in: an ambiguous client timeout requires reconciliation before retrying, because there is no check-in request deduplication key.

A `page` request without a token captures the latest committed sequence. Use its returned `token` to repeat that exact snapshot and `next` for the next older page. Pages contain up to 100 entries, and newer check-ins do not shift a captured page. An empty first page has no token; requesting it again captures a new snapshot. Close queues a closure and drains check-ins accepted before completion. Read pages before closure; query RPCs on a completed Flow depend on server retention and support. The server's Flow retention policy must retain the run for the entire time the gym is a member and for any desired post-closure access.

## Design and limits

Member maps use 4,096 fixed FNV-1a partitions. The controller selects and locks only the normalized card's partition on each write and loads only that partition for reads. Version checking protects against stale updates; a partition lock ensures same-partition read-modify-write operations cannot overwrite each other. Different partitions proceed independently, while different cards that hash to the same partition can briefly contend. The partition count and hash are persisted schema and require migration to change.

The check-in queue has one consumer; its Step writes a bounded current chunk of 100 and archives full chunks by sequence. A page reads at most two relevant archived chunks plus the current chunk, not the entire log. Sequence tokens identify the last entry in a snapshot. No deletion or expiry is implemented; provision Dex storage and retention for the required log lifetime. Check-in acceptance does not require the card to exist in the directory. No provider integrations or connectors are needed.

The controller chooses exact map loads and locks; use its methods rather than directly invoking mutation RPCs without those options. Application operators must control access to the Dex server and controller; no role authorization is implemented. The local example does not provide TLS, production deployment, request deduplication for check-ins, or a multi-process service interface.

## Check

```sh
./check.sh
```

This formats-checks and builds the Go code and regenerates a valid FDG 2.0 definition. Runtime validation requires a running Dex Server and Worker; a successful build alone does not establish runtime behavior.
