# Climbing gym directory

One `GymFlow` owns each gym's directory and check-in log. The controller is a newline-delimited JSON command program, and embeds the Dex worker. No external services or UI are used. It trusts its caller; put authorization at the deployment boundary before exposing it to staff.

The directory uses 4,096 FNV-1a partitions keyed by trimmed, uppercase card number. Each operation loads one bucket, and saves lock that bucket. Save accepts `expectedVersion`: use zero to register and the version returned by `get` to update. A stale version or a Dex lock conflict must be retried after reading the member. Partition collisions share a lock. The hash, partition count and canonicalization are persisted schema.

Check-ins are queued durably and a single step appends to chunks of 100. An accepted check-in is queued, not necessarily visible immediately. Pages use a sequence watermark as their token; save the returned `token` to repeat a page and use `next` for older entries. A blank input token begins a new snapshot. Order is reverse acceptance/processing order; timestamps are recorded as supplied and are not sorted. This assumes check-ins arrive in chronological order. Backdated or out-of-order timestamps require a different indexed storage design to satisfy strict timestamp ordering. Each page loads at most two archived chunks and the active chunk. The close action queues a close marker under the same lock as check-in admission and completes after earlier queued check-ins. Closed Flow state remains retained by Dex; configure server retention separately. Gym IDs must not be reused, including after closure.

## Run

Requires Go 1.24, dexcli compatible with SDK v1.45.16, and a Dex server. In one terminal:

```
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
```

In another, set `DEX_ADDRESS` to the printed Dex Server address (default `127.0.0.1:8801`) and run `go run .`. Send one JSON object per line; each response is one JSON object. Examples:

```json
{"action":"open","gym":"north"}
{"action":"save","gym":"north","expectedVersion":0,"member":{"card":" abc-12345 ","name":"Alex","tier":"standard","waiverDate":"2025-01-02","belayCertified":true}}
{"action":"get","gym":"north","card":"ABC-12345"}
{"action":"checkin","gym":"north","card":"abc-12345","time":"2026-01-01T12:00:00Z"}
{"action":"page","gym":"north"}
{"action":"page","gym":"north","token":"1"}
{"action":"close","gym":"north"}
```

The caller supplies a check-in time in RFC 3339. Check-in requests are not deduplicated: retry only when the caller knows a prior request was rejected, or add a business event ID and deduplication policy. Closing rejects later check-in admission; save requests should stop when closure is requested. The SDK may report lock conflicts; the controller returns them to the caller.

Run `./check.sh` to format-check, render FDG 2.0, and build. The controller uses local plaintext Dex and is a demonstration boundary, not a production authentication service.
