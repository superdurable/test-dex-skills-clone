# Meter readings with Dex (TypeScript)

- `src/meter-flow.ts` – `MeterReadingFlow`: one Flow per meter (`meter-<id>`). Steps `AddToConsumption` → `CheckForLeak`, looping over a `readings` Channel; closes with `forceCompleteIfChannelsEmpty`, so a quiet meter has no running Flow.
- `src/controller.ts` – `submitReading` (start-or-publish, idempotent per meter+sequence) and `getProgress`.
- `src/main.ts` – starts Worker + Client + HTTP controller. `POST /readings {meterId,sequence,volumeLiters}`, `GET /meters/:id/progress`.
- Run: `DEX_FLOW_SERVICE_ADDRESS=host:port DEX_TEST_SERVICES_URL=... npm start` (PORT optional).

Assumptions: sequence numbers identify a reading; "done" counts per active run (resets when a meter goes quiet and later restarts; a closed run stays readable until retention); resends are skipped via the last 200 handled sequences within a run, and across runs the consumption service dedups by reference.
