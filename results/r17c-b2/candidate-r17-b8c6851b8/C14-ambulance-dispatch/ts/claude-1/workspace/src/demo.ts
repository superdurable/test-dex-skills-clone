import { startApplication } from "./app.js";
const app = await startApplication();
const n = process.argv[2] ?? `T${process.pid}`;
await app.controller.reportIncident({ incidentNumber: n, address: "12 Harbor Street" });
console.log(await app.controller.waitUntilClosed(n, 600_000));
console.log(JSON.stringify(await app.controller.getState(n), null, 1));
await app.stop();
