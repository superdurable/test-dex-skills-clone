# Adoption applications on Dex

- `src/adoption-application-flow.ts` – `AdoptionApplicationFlow` (Flow ID `application-<number>`)
- `src/home-visit-flow.ts` – `HomeVisitFlow` (Flow ID = visit number, `visit-<number>` for applications); also startable directly by partner shelters
- `src/services.ts` – the visit service, replaced by fixed results (visit number containing `slow` never finishes, `fail` fails, otherwise passes)
- `src/controller.ts` – start, withdraw, decide, partner visit start, visit stop, read state
- `src/server.ts` – thin HTTP wrapper over the controller (routes listed inside)

Run: `dexcli dev`, then `npm run build && npm start` (DEX_SERVER_ADDRESS defaults to `localhost:8801`, the `dexcli dev` address).
Acceptance against a running server: `DEX_SERVER_ADDRESS=localhost:8801 npm run acceptance -- <unique-suffix>`.
FDG check: `npm run visualize`.
