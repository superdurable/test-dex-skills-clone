import { VisaController } from "./controller.js";
import { startDexApplication } from "./registry.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const app = await startDexApplication(serverAddress);
const controller = new VisaController(app.client, app.visaFlow);
const server = controller.listen(Number(process.env.PORT ?? 8080));
const shutdown = async () => { server.close(); await app.stop(); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
console.log(`visa controller on :${process.env.PORT ?? 8080}, dex ${serverAddress}`);
