# Hotel room state

Each hotel code and room number identifies one long-lived Dex RoomFlow. Dex
atomically claims the identity and stores the original registration details.
The PMS Step gets a registration number. A commit Step saves the room and starts
key-card setup in the same commit. The register endpoint waits for that first
commit. Both provider calls use stable references and can be retried by Dex.

A short lock protects the room and its revision during mutations. Staff edits
send the revision they last read. The key-card result is merged into the current
room under the same lock. Readers fetch the committed snapshot or long-poll
for a greater revision. Dex Attribute Store sync projects the committed room
asynchronously to PostgreSQL.

## Install and run

Use Node.js 22 or 24 and a compatible Dex server. Install and compile with
`npm ci` and `npm run build`. With `dexcli` installed, `npm run check` also
generates and validates the Flow definition at `dist/room.json`.

Set `DEX_TEST_SERVICES_URL` to the supplied service base URL and
`DEX_SERVER_ADDRESS` to your Dex gRPC address. The default Dex address is
`127.0.0.1:8801`. Run `npm start` to start the Worker and controller in one
process. The controller listens on loopback, defaults to port 8080, and
accepts `PORT=0` to pick a free port. It prints the bound port and PID when
ready. `DEX_BLOB_CACHE_DIR` optionally sets the local SDK cache directory.
The controller assumes a trusted caller boundary for manager and staff access.

### PostgreSQL projection

1. Apply `sql/room_states.sql` to the reporting database before starting Dex.
2. Give Dex's database role `SELECT`, `INSERT`, and `UPDATE` on
   `public.room_states` and `public.dexzd_attribute_sync_fencing`. Give analysts
   `SELECT` on `public.room_states`.
3. Set `DEX_ZD_ATTRIBUTE_STORE_DSN_ROOM_STATES` on the Dex server to its
   PostgreSQL connection string. Use the `attributeStore` section from
   `attribute-store.yaml` in the server configuration. With a local dev stack,
   pass `--attribute-store-config attribute-store.yaml` to `dexcli dev`, using
   free gRPC and Web ports and a separate `--zd-data-dir`.
4. Set `ROOM_ATTRIBUTE_STORE=room_states` for the controller before registering
   rooms. Leaving it unset allows the service-only test environment to run
   without PostgreSQL.

The table contains one row per room, with queryable room fields, the full
JSONB snapshot, and its revision. `last_cleaned_at` is UTC ISO 8601 text and
can be cast to `timestamptz`. Enable the projection before onboarding rooms.
Dex does not backfill old Attribute writes and may drop pending writes after
its configured retry window. The Dex server logs identify affected runs.

## HTTP API

| Method and path | Result |
| --- | --- |
| `POST /rooms` | Registers the room and returns HTTP 200 with the committed snapshot. The same original details return the current room. Different details return 409. A 503 during provisioning can be retried with the same body. |
| `GET /rooms/{hotelCode}/{roomNumber}` | Returns the latest committed snapshot. |
| `GET /rooms/{hotelCode}/{roomNumber}?afterRevision=1` | Waits up to 25 seconds for a newer revision. Returns 200 with the latest snapshot or 204 if the room has not changed. |
| `PATCH /rooms/{hotelCode}/{roomNumber}` | Applies changes against the supplied revision. HTTP 409 means reload the room and retry the intended change. |

Use URL-encoded path segments. Hotel codes and room numbers are case-sensitive
strings. Registration compares the original submitted strings and values,
even after later staff edits. `lastCleanedAt` accepts UTC timestamps with
seconds and optional milliseconds, or `null` for unknown. The status values
are `clean_and_vacant`, `occupied`, `needs_cleaning`, and `out_of_order`.

Example registration body

```json
{
  "hotelCode": "BER01",
  "roomNumber": "0101",
  "status": "clean_and_vacant",
  "rateClass": "standard",
  "housekeepingNotes": "",
  "lastCleanedAt": null
}
```

Example staff edit

```json
{
  "expectedRevision": "1",
  "changes": {
    "status": "occupied",
    "housekeepingNotes": "Extra towels supplied"
  }
}
```

A snapshot includes the registration fields, the PMS `registrationNumber`,
`keyCardSetup` (null while pending), and the decimal string `revision`. The
front desk reads a snapshot first and then long-polls with its last applied
revision. After a 204 or transient connection error it reissues the wait with
the same revision. After a 200 it renders that snapshot and advances its
revision. A wait issued after a change already committed returns immediately.
