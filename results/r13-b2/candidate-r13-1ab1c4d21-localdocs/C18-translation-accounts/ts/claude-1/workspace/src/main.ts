import { createServer, type IncomingMessage } from "node:http";
import { TranslationController } from "./controller.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const vendorUrl = process.env.DEX_TEST_SERVICES_URL;
if (vendorUrl === undefined) throw new Error("DEX_TEST_SERVICES_URL is not set");
const port = Number(process.env.PORT ?? 8080);

const controller = new TranslationController();
await controller.start(serverAddress, vendorUrl);

async function readJson(request: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean);
  const send = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  try {
    const method = request.method ?? "GET";
    if (method === "POST" && url.pathname === "/translations") {
      const b = await readJson(request);
      for (const k of ["customerId", "documentName", "targetLanguage"]) {
        if (typeof b[k] !== "string" || b[k] === "") return send(400, { error: `${k} is required` });
      }
      return send(202, await controller.submitDocument(b));
    }
    if (parts[0] === "translations" && parts[1] !== undefined) {
      const number = decodeURIComponent(parts[1]);
      if (method === "GET" && parts.length === 2) return send(200, await controller.getTranslation(number));
      if (method === "POST" && parts[2] === "retry") return send(200, await controller.retryTranslation(number));
      if (method === "POST" && parts[2] === "stop") return send(200, await controller.stopTranslation(number));
    }
    if (method === "GET" && url.pathname === "/accounts") return send(200, await controller.getAccountStatuses());
    if (parts[0] === "accounts" && parts[1] !== undefined) {
      const index = Number(parts[1]);
      if (method === "GET" && parts.length === 2) return send(200, await controller.getAccountStatus(index));
      if (method === "POST" && parts[2] === "close") return send(200, await controller.closeAccount(index));
    }
    return send(404, { error: "not found" });
  } catch (error) {
    return send(error instanceof RangeError ? 400 : 500, { error: String(error instanceof Error ? error.message : error) });
  }
});
server.listen(port, "127.0.0.1", () => console.log(`controller listening on ${port}`));

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server.close(); // stop admitting requests first
  await controller.stop();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
