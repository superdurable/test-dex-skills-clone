# Room state (Dex, Java)

Dex SDK `io.superdurable:dex-sdk:1.45.2`. One long-lived `RoomFlow` per room, Flow ID `room~{hotel}~{room}`
(codes: letters, digits, `_ . -`).

Run: start Dex (`dexcli dev`), then
`DEX_ADDRESS=127.0.0.1:8801 PORT=8080 DEX_TEST_SERVICES_URL=... mvn -q compile exec:java`.
Env: `ROOM_ATTRIBUTE_STORE` (default `room_states`).

API (`Main`): `POST /rooms`, `GET /rooms/{h}/{r}`, `PATCH /rooms/{h}/{r}`, `POST /rooms/{h}/{r}/{status|rate-class|notes|clean}`,
`GET /rooms/{h}/{r}/watch?after=<revision>` (long poll).

Design
- Register: Flow started with request ID = hash of all details (same details -> same run returned, key cards once;
  different details -> already-started -> 409). `RegisterWithPms` calls PMS with reference `pms-<flowId>`, saves the
  record + `revision=1` and starts `SetupKeyCards` in one commit. The controller returns once `revision>0`.
- `SetupKeyCards` (reference `keys-<flowId>`, 10 min timeout/heartbeat, 5 attempts) holds no lock; `RecordKeyCards`
  adds the result under the record lock. Failure route records `keyCardStatus=FAILED`.
- Changes: RPC `changeRoom` locks `revision`; concurrent callers get a lock conflict, retried briefly, then 409
  "try again" (nothing applied). Optional `expectedRevision` gives 409 STALE.
- Front desk: every change bumps `revision`; `watch` uses an Attribute-match wait on it, then reads one snapshot.
- SQL: every record attribute is `syncToAttributeStore()`; see `schema.sql`, `attribute-store.yaml`.
