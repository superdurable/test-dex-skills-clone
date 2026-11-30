# Visa application process (Dex, TypeScript)

- `src/visa-flow.ts` – the `VisaApplicationFlow` process (Steps, RPCs, Dex Web Action, 14-day timeout handler)
- `src/services.ts` – portal and notifier stand-ins returning fixed results (swap via `startVisaApplication({services})`)
- `src/app.ts` – Registry, Worker, Client wiring
- `src/controller.ts` – `startApplication`, `choosePickupSlot`, `getState`, `watchSecurityCheck`, `waitForOutcome`
- `test/visa.test.ts` – integration tests; `DEX_FLOW_SERVICE_ADDRESS=host:port npm test` against `dexcli dev`
- `npm run visualize` – FDG analysis (`valid: true`)
