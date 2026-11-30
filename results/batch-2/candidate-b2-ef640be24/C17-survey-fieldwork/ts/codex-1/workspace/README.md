# Survey studies — incomplete draft

This workspace contains a preliminary fieldwork Flow and a proposed design. The study Flow, controller, retry operation, start options and integration tests have not been implemented. In particular, this draft does not yet enforce the 30-day timeout: a future controller must supply a 30-day Flow timeout and initialize `fieldwork-input` when starting each run. The fixed panel service returns immediately, so this draft does not demonstrate stopping a long-running job or payments. Do not use it for fieldwork.

`npm install` and `npm run build` type-check the draft. Dex SDK 1.45.16 supports Node 22 or 24; Node 26 in the current environment is outside its supported range. `dexcli visualize src/fieldwork.ts --schema-version 2.0 --json --out definitions/fieldwork` renders its graph. Neither check establishes correct runtime behavior.
