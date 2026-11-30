# Hotel room state

Each hotel code and room number owns a long-lived Dex Flow. The Flow ID and provider references are stable across retries. The start stores the original registration details atomically so concurrent or later requests can compare against them even after staff edits. The PMS Step saves the first visible room snapshot and schedules key-card setup in the same commit. Setup calls run without the room lock. A short Step takes the lock and adds the result to the latest room snapshot. Provider retries reuse the original reference, and a durable timer restarts a retry cycle after exhaustion.

Staff submit a patch against the revision they read. The RPC checks that revision under the room lock and commits the patch and the next revision together. A stale revision or lock conflict tells the caller to refresh and retry. The change endpoint waits for a revision greater than the caller's cursor and reads the committed snapshot, including any changes that landed between the wait and the read.

Dex also syncs the room snapshot to PostgreSQL. Each SQL row comes from one snapshot and exposes the room fields as queryable columns.

## Run locally

Use Node.js 22 or 24, a compatible `dexcli`, and a PostgreSQL database. Set `DEX_TEST_SERVICES_URL` to the supplied service URL. Install dependencies and compile with `npm ci && npm run build`.

Apply the schema as the database owner. Set the Dex DSN to a PostgreSQL connection URI with a role that has `SELECT`, `INSERT`, and `UPDATE` on `public.room_states` and `public.dexzd_attribute_sync_fencing`. Analysts need only `SELECT` on `public.room_states`.

```sh
psql "$ROOM_SCHEMA_ADMIN_DSN" -v ON_ERROR_STOP=1 -f schema.sql
export DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS='postgres://dex_writer:password@127.0.0.1:5432/rooms'
mkdir -p .local
```

Start your own Dex instance on free ports and record its PID. Use a persistent state directory for the room records.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.local/dex" \
  --server-log-folder "$PWD/.local/dex-logs" --attribute-store-config "$PWD/attribute-store.yaml" \
  --open=false --connectors-mcp=false &
ROOM_DEX_PID=$!
printf 'dexcli %s\n' "$ROOM_DEX_PID" >> .local/pids
```

After Dex is ready, start the controller and Worker as one process.

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 ROOM_HTTP_PORT=18080 node dist/main.js &
ROOM_CONTROLLER_PID=$!
printf 'controller %s\n' "$ROOM_CONTROLLER_PID" >> .local/pids
```

From the launching shell, stop your instance with `kill -TERM "$ROOM_CONTROLLER_PID"` followed by `kill -INT "$ROOM_DEX_PID"`. If testing against a Dex instance without a configured PostgreSQL store, you can start the controller with `ROOM_ATTRIBUTE_STORE=off` for a room API run without SQL sync. Use the configured store from the first registration for a SQL-enabled run.

## Controller API

| Method and path | Behavior |
| --- | --- |
| `POST /rooms` | Register with the six fields below. Returns `200` after the room and PMS number commit. An exact repeat returns the current record, including later edits. Different original details return `409`. |
| `GET /rooms/{hotel_code}/{room_number}` | Read the latest committed snapshot. |
| `PATCH /rooms/{hotel_code}/{room_number}` | Edit any subset of the four mutable fields. Supply `expected_revision` from the snapshot you edited. On `409`, refresh and retry. Send a stable `Idempotency-Key` header when retrying an identical submission after a lost response. |
| `GET /rooms/{hotel_code}/{room_number}/changes?after={revision}` | Wait for a newer committed snapshot. Returns `200` with the snapshot or `204` after a quiet wait. Call again immediately after either response, using the highest revision received. Use `after=0` to watch for the first commit of a registration in progress. |

Encode the hotel code and room number as separate URL path components. Keep identifiers as strings so leading zeros are preserved. The controller assumes a trusted caller, with access for manager, front desk, and housekeeping enforced outside this service. The last-cleaned time is a UTC ISO 8601 string, with seconds and optional milliseconds, or `null` if unknown. Housekeeping notes may be empty. Status values are `clean_and_vacant`, `occupied`, `needs_cleaning`, and `out_of_order`. The initial revision is 1. The key-card result is `null` while setup is pending.

```sh
curl -fsS http://127.0.0.1:18080/rooms -H 'Content-Type: application/json' -d '{
  "hotel_code": "BER01",
  "room_number": "0101",
  "status": "clean_and_vacant",
  "rate_class": "standard",
  "housekeeping_notes": "",
  "last_cleaned_at": null
}'

ROOM_REVISION=$(curl -fsS http://127.0.0.1:18080/rooms/BER01/0101 | jq -r .revision)

curl -fsS -X PATCH http://127.0.0.1:18080/rooms/BER01/0101 \
  -H 'Content-Type: application/json' \
  -d "$(jq -nc --argjson revision "$ROOM_REVISION" '{expected_revision:$revision,patch:{status:"occupied"}}')"

curl -i 'http://127.0.0.1:18080/rooms/BER01/0101/changes?after=1'
```

## SQL

Dex updates `room_states` asynchronously. The table has one row per room and exposes the full state in `state`. For example, analysts can query availability with ordinary SQL.

```sql
SELECT hotel_code, rate_class, count(*) AS rooms_available
FROM public.room_states
WHERE status = 'clean_and_vacant'
GROUP BY hotel_code, rate_class;
```

Cast `last_cleaned_at` to `timestamptz` for timestamp operations. Dex retries projection failures within its configured retry window. Its dropped-entry metric and server logs identify exhausted writes. To reproject a room after fixing the database, submit a PATCH with one of its existing field values against its current revision.
