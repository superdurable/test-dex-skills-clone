# Parking treasury sync

One Dex Flow owns each agreement. Its durable timer claims the next numbered slot and advances the due time by six hours. Booking runs in a separate Step branch, so an in-flight booking or a failed export leaves the schedule free to advance. Operator actions claim an exact slot under the same lock as the timer, then replace the timer using the action time as the new anchor.

The Flow loads the meter total for each export and uses one ledger reference for that agreement and export number. Three confirmed rejections in a booking round put the export in the operator's queue. A retry starts a fresh round with the original amount and reference. The agreement completes when all slots are booked or skipped.

## Run

Use Node.js 24 and a running Dex Server. Set `DEX_ADDRESS` to its gRPC address and provide the services URL from `SERVICES.md` in `DEX_TEST_SERVICES_URL`. The controller defaults to the local Dex gRPC address `127.0.0.1:8801` when `DEX_ADDRESS` is unset.

```sh
npm ci
npm run build
npm run worker
```

In another terminal using the same Dex address, run the controller. It prints JSON.

```sh
npm run parking -- start city-meters 360
npm run parking -- state city-meters
npm run parking -- run-next city-meters 1
npm run parking -- skip-next city-meters 2
npm run parking -- retry city-meters 1 1
npm run parking -- skip-failed city-meters 3 1
```

Use `nextExport.exportNumber` from `state` for the next-slot commands. Use `exportNumber` and `round` from the corresponding `failedExports` entry for a failure decision. A command targets the slot or round it names, so a stale command leaves the current slot or round alone. Repeating the same command after an unknown controller outcome is safe. Run `npm run check` with `dexcli` installed to build and validate the Flow graph.

## Assumptions

- The first scheduled export is due six hours after agreement start. Run-now and skip-next reset the cadence from the accepted action time. An already-due slot belongs to the timer.
- Skipped slots count as done. The meter API owns the takings periods by agreement and export number, so a skip makes no booking call and passes the next period number unchanged.
- The agreement ID uniquely identifies one agreement. The same ID and export count can be replayed to recover the original run ID.
- The failure queue in `state` is the operator's work list. It includes the provider's rejection reason and the current decision round. If a transport or response error leaves the booking outcome uncertain after technical retries, retry that export using its original reference to reconcile it. A confirmed ledger rejection can be skipped.
