# Meter readings on Dex (TypeScript)

- `src/meter-flow.ts` – `MeterReadingsFlow`: one short Flow per meter (Flow ID `meter-<meterId>`). Step `HandleReading` takes one queued reading at a time (arrival order), calls consumption (`reference = meterId:sequence`) then leak detection, bumps `handled-count`, then closes with `forceCompleteIfChannelsEmpty` or loops. RPCs: `submitReading` (append only), `describeProgress` (read-only: handled / leaks / waiting).
- `src/controller.ts` – `submitReading(reading)` (start-or-publish, retried; request IDs `start:`/`publish:` + meterId:sequence make gateway resends safe) and `getProgress(meterId)`.
- `src/main.ts` – HTTP wrapper: `POST /readings {meterId,sequence,volumeLiters}`, `GET /meters/:id/progress`.
- `src/demo.ts` – end-to-end check (50-reading burst with resends).

Run: `DEX_FLOW_SERVICE_ADDRESS=host:port DEX_TEST_SERVICES_URL=... npm start` (`npm run demo` for the check).
