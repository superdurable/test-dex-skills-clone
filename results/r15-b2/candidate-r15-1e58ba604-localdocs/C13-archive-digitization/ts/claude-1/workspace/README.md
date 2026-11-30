# Digitization (Dex, TypeScript)
Build `npm i && npx tsc`; run `DEX_FLOW_SERVICE_ADDRESS=<dex addr> DEX_TEST_SERVICES_URL=... PORT=3000 node dist/main.js`.
Controller: `POST /digitizations {collectionId, boxCount}`, `POST /digitizations/:id/stop`, `GET /digitizations/:id`.
