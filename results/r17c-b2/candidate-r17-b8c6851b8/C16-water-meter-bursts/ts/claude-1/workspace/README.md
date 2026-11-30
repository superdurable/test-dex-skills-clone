# Meter readings on Dex
- `src/meter-flow.ts`: `MeterReadingsFlow` (Flow ID = meter ID, one short run per burst).
- `src/controller.ts`: `ingest(reading)` (every gateway delivery), `progress(meterId)`.
- `src/main.ts`: starts Worker+Client and runs a demo burst. `npm install && DEX_FLOW_SERVICE_ADDRESS=host:port DEX_TEST_SERVICES_URL=... npm start`
