# Archive digitization (Dex, TypeScript)

SDK `@superdurable/dex` 1.45.16, `dexcli` 1.48.0-dev. TypeScript pinned to 5.9 (the FDG analyzer fails on TypeScript 7).

- `src/digitization-flow.ts` – `DigitizationFlow`: one Flow per collection, two parallel Step chains (`RecognizeBoxText`, `CorrectBoxColors`), `stopDigitization` RPC.
- `src/services.ts` – fixed-result stand-ins for the OCR and color services.
- `src/controller.ts` – `startDigitization`, `stopDigitization`, `getDigitizationState`, `waitUntilDigitizationEnded`.
- `src/main.ts` – `serve` (Worker) or `start|stop|state` commands.

Run: `dexcli dev`, `npm run serve`, then `node dist/main.js start <collection> <customer> <boxes>` / `stop <collection>` / `state <collection>`.
Test: `DEX_FLOW_SERVICE_ADDRESS=<dev server> npm test`. FDG check: `npm run visualize`.
