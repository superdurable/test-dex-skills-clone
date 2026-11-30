# Meter readings (Dex, TypeScript)

- `src/meter-readings-flow.ts` – the process: one `MeterReadingsFlow` run per burst of one meter (Flow ID `meter-<meterId>`).
- `src/services.ts` – stand-ins for the consumption and leak-check services (fixed results).
- `src/controller.ts` – minimal controller: `start`, `ingestReading`, `getProgress`, `waitUntilIdle`, `stop`.
- `src/main.ts` – demo: a 50-reading burst, a resend, a second meter.

Run: `dexcli dev -dex-port 18801 -web-port 18802 -open=false`, then
`DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:18801 npm start`.
FDG check: `dexcli visualize -json -out - -typescript-compiler <typescript 5.x dir> -flow MeterReadingsFlow src/meter-readings-flow.ts`.
