# Archive digitization

A Dex Flow owns one collection's digitization. OCR and color correction run independently, in ascending box order. Each track checkpoints a box only after its service confirms completion and waits at least one minute before admitting its next box. Even a 2,000-box collection has only two active processing tracks.

The stop command records a durable stop request and wakes both cooldowns. The stop request and box admission are ordered by short Dex Attribute locks. A box counts as in flight from the commit that admits it. An admitted box finishes before its track stops. The Flow ends after both tracks reach a terminal state.

## Run

Use Node.js 24 and a Dex server. Set `DEX_FLOW_SERVICE_ADDRESS` to its gRPC address if it differs from `127.0.0.1:8801`. Provide `DEX_TEST_SERVICES_URL` to the worker as described in [SERVICES.md](SERVICES.md).

```sh
npm ci
npm run build
npm run worker
```

Run the controller in another terminal against the same Dex server.

```sh
npm run control -- start C-17 2000
npm run control -- status C-17
npm run control -- stop C-17
npm run control -- status C-17
```

The controller returns JSON. Status reports each track's completed count, current box if admitted, and `stoppedEarly` once an archivist's stop has ended the track before its last box. If the service never confirms a box within Dex's retry budget, that track reports `failed` with its last confirmed count. The other track continues independently.

## Assumptions and restart behavior

- The service requests identify the collection using `collection_id`, the only scope identifier in the supplied contracts. The app uses it as the customer scope for each service's cooldown.
- Each collection ID identifies one logical digitization, with boxes numbered from 1 through the supplied count. Repeating the same start attaches to the existing retained run. A different box count for that collection is rejected while the run is retained.
- Keep Dex's persistent state when restarting servers. Dex resumes from the last committed box. If a service accepted an attempt whose result Dex could not commit, the retry uses the same collection, service, and box reference so the service returns its original result. Closed runs remain readable for the server's configured retention period.
