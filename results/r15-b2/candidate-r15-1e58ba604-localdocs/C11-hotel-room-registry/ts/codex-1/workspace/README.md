# Hotel room state

A long-lived Dex Flow owns each room. Its ID is derived from the exact hotel
code and room number. Registration claims the ID and saves the original
registration details atomically at start. The PMS Step obtains the number,
commits the first room state, and schedules key-card setup in the same commit.
The controller waits only for that first state.

The key-card call runs without the room lock. A short follow-up Step merges
its result into the latest room state under the same lock as staff edits.
Each committed change advances a revision. A device can read once, then
long-poll for a revision greater than the one it displayed. PostgreSQL
receives the latest snapshot through Dex Attribute Store sync.

## Run

Use Node.js 24, `dexcli`, and a PostgreSQL database. The HTTP controller
binds to loopback and assumes a trusted caller. An application exposing it
to devices needs to provide authentication and role checks at its boundary.

1. Run `npm ci` and `npm run check`.
2. Apply `schema.sql` once to the destination database as its owner.
   Give the Dex database role `SELECT, INSERT, UPDATE` on
   `public.room_states` and `public.dexzd_attribute_sync_fencing`.
   Give the analyst role `SELECT` on `public.room_states` and schema
   usage. The Dex role also needs schema usage.
3. Set `DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS` to the Dex role's PostgreSQL
   connection string. Start a Dex Server configured with
   [attribute-store.yaml](attribute-store.yaml). For an isolated dev setup,
   choose free ports and use a dedicated state directory.

   ```sh
   dexcli dev --dex-port "$ROOM_DEX_PORT" --web-port "$ROOM_DEX_WEB_PORT" \
     --zd-data-dir "$PWD/.local/dex-state" --flow-rendering-dir "$PWD/dist" \
     --attribute-store-config "$PWD/attribute-store.yaml" --open=false \
     --connectors-mcp=false
   ```

4. Run the controller with the provided `DEX_TEST_SERVICES_URL` in its
   environment. Set `DEX_SERVER_ADDRESS` to the Dex gRPC address and `PORT`
   to the controller port. The default controller port is 8080, and `PORT=0`
   lets the OS choose a free port.

   ```sh
   DEX_SERVER_ADDRESS="127.0.0.1:$ROOM_DEX_PORT" PORT=0 npm start
   ```

## Controller

Requests and responses use JSON. A room's code and number are case-sensitive
strings of up to 128 UTF-8 bytes each. Room numbers retain leading zeros.
Use a timestamp with a time zone or `null` for `lastCleanedAt`. The
controller preserves its supplied spelling for exact registration comparison.

- **Register** with `POST /rooms`.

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

  A 200 response contains the committed room, its registration number,
  `keyCardSetup` (null while pending), and its revision. Repeat the original
  details to get the current room, even after staff have edited it. Different
  original details return 409. If the request times out waiting for the PMS
  commit, it returns 503 and the same details can be submitted again.

- **Read** with `GET /rooms/state?hotelCode=BER01&roomNumber=0101`.
  The first committed revision is 1.
- **Edit** with `PATCH /rooms/state?hotelCode=BER01&roomNumber=0101`.
  Send the revision the device saw and the fields it changed.

  ```json
  {
    "expectedRevision": 1,
    "changes": {
      "status": "needs_cleaning",
      "housekeepingNotes": "Replace towels"
    }
  }
  ```

  Editable fields are `status`, `rateClass`, `housekeepingNotes`, and
  `lastCleanedAt`. The four status values are `clean_and_vacant`, `occupied`,
  `needs_cleaning`, and `out_of_order`. A 409 response asks the device to
  refresh and retry. A successful edit returns the committed snapshot.

- **Watch** with `GET /rooms/watch?hotelCode=BER01&roomNumber=0101&after=1`.
  Start with the revision from a read. On 200, display the returned snapshot
  and immediately watch using its revision. On 204, immediately watch again
  with the same revision. After a connection failure, reconnect using the
  last displayed revision. A change committed before or between watch
  requests is eligible immediately. A watch can return a newer revision
  than the one that woke it.

Provider attempts use stable references per room and operation. After three
failed attempts, Dex waits a minute before starting another retry cycle.
The key-card attempt and heartbeat budgets both accommodate the documented
eight-minute call. Staff can edit a registered room while setup is pending.

## Analyst queries

```sql
SELECT hotel_code, room_number, status, rate_class, housekeeping_notes,
       last_cleaned_at::timestamptz AS last_cleaned_at, registration_number,
       key_card_setup, revision
FROM public.room_states;
```

Dex projects each committed snapshot asynchronously. If Dex drops sync
entries after an extended database outage, compare the affected rows with
the room state API and reapply a current field value through the edit API
to republish the full snapshot. The Dex metric
`dexzd_attribute_sync_dropped_entries_total` tracks dropped entries.
