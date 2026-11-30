import { startDexApplication } from "./app.js";
import { loadConfig } from "./config.js";
import { AdoptionController, createController } from "./controller.js";

const config = loadConfig();
const app = await startDexApplication(config);
const controller = new AdoptionController(app.client, app.applicationFlow, app.homeVisitFlow, config);
const server = createController(controller);
await new Promise<void>((resolve) => server.listen(config.httpPort, resolve));
console.log(`adoption controller listening on http://127.0.0.1:${config.httpPort}`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server.close();
  await app.stop();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
