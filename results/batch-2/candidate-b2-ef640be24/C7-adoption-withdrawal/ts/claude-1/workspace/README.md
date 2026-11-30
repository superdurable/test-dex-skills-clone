# Adoption applications on Dex (TypeScript)

- `src/home-visit-flow.ts` – `HomeVisitFlow`: the home visit as its own job (Flow ID = visit number). Polls the visit service; ends itself after 21 days (Step limit, so it holds however the visit was started) as `fail`, end reason `timed-out`.
- `src/adoption-application-flow.ts` – `AdoptionApplicationFlow`: starts the visit, waits for it, then the counselor. `withdrawApplication` and `recordCounselorDecision` share one status lock and check the committed status, so a withdrawal always wins; after the counselor's decision it changes nothing. A withdrawal cancels the waits and `CloseWithdrawnApplication` stops the visit and records `stopped-visit-number`.
- `src/controller.ts` – submit, withdraw, approve/decline, read state, plus partner start / stop / lookup of a visit.
- `src/services.ts` – fake visit service (visit number suffix `-slow` stays pending, `-fail` fails, else passes).
- `src/demo.ts` – runs every journey. `dexcli dev` in one terminal, then `npm run demo`.
