# Visa application process (Dex, TypeScript)

Build/run: `npm install && npm run build`, then
`DEX_FLOW_SERVICE_ADDRESS=<dex grpc addr> DEX_TEST_SERVICES_URL=<url> PORT=3000 npm start`.

Controller (HTTP, JSON):
- `POST /applications` `{applicationNumber, traveler, documents}` – start (idempotent per number)
- `POST /applications/:n/pickup-slot` `{slot}` – traveler picks slot (409 if not awaiting one)
- `GET /applications/:n` – current state; `GET /applications/:n/changes?phase=&checkStatus=&timeoutMs=` – long poll for live updates

Assumptions: the Flow ends (completed) after submission failure, overdue check, refusal, or slot choice;
overdue/refused do not withdraw the case; refusal sends no notification; the portal is polled with
backoff 5s→10min; the 3-day check clock starts at submission; a 14-day Flow timeout (Handler policy) withdraws
the case, notifies the traveler and records "expired". Notifications are not deduplicated by the service,
so a retry may rarely send one twice. `VISA_FLOW_DEADLINE_MS` overrides the 14 days for testing only.
