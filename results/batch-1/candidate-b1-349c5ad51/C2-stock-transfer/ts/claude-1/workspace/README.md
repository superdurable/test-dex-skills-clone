# Warehouse transfer (Dex, TypeScript)

- `src/transfer-flow.ts` – `WarehouseTransferFlow` (one Flow per transfer, Flow ID = transfer ID).
- `src/stages.ts` – the four stages and their reversals, with stable idempotency references.
- `src/warehouse-service.ts` – stand-in warehouse system (fixed results).
- `src/controller.ts` – `requestTransfer` (the only user action) and `getTransferState`.
- `src/app.ts` / `src/main.ts` – wiring and demo.

Commands: `npm run check`, `npm run visualize` (FDG), `dexcli dev --flow-rendering-dir build`, `npm start`,
`node --import tsx --test src/transfer.test.ts` (needs `dexcli dev` running).
Versions: `@superdurable/dex` 1.45.16, `dexcli` 1.48.0, `typescript` 5.9.3 (the analyzer needs 5.x).
