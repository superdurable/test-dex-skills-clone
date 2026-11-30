import http from "node:http";
import { startApp } from "./app.js";
import { Conflict, NotFound, TranslationController } from "./controller.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const vendorUrl = process.env.DEX_TEST_SERVICES_URL;
if (!vendorUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
const port = Number(process.env.PORT ?? 3000);

const app = await startApp({ serverAddress, vendorUrl, blobCacheDirectory: process.env.BLOB_CACHE_DIR });
const controller = new TranslationController(app);

async function readJson(request: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

async function route(method: string, path: string, request: http.IncomingMessage): Promise<[number, unknown]> {
  let m: RegExpMatchArray | null;
  if (method === "POST" && path === "/submissions") return [202, await controller.submit(await readJson(request))];
  if (method === "GET" && path === "/accounts") return [200, await controller.accounts()];
  if (method === "GET" && (m = path.match(/^\/accounts\/([^/]+)$/))) return [200, await controller.account(m[1]!)];
  if (method === "POST" && (m = path.match(/^\/accounts\/([^/]+)\/close$/))) return [200, { result: await controller.closeAccount(m[1]!) }];
  if (method === "GET" && (m = path.match(/^\/translations\/([^/]+)$/))) return [200, await controller.translation(m[1]!)];
  if (method === "POST" && (m = path.match(/^\/translations\/([^/]+)\/stop$/))) { await controller.stopTranslation(m[1]!); return [200, { stopped: true }]; }
  if (method === "POST" && (m = path.match(/^\/translations\/([^/]+)\/retry$/))) return [202, await controller.retryTranslation(m[1]!)];
  return [404, { error: "not found" }];
}

const server = http.createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  route(request.method ?? "GET", path, request)
    .then(([status, body]) => [status, body] as const)
    .catch((error: unknown) => {
      const status = error instanceof NotFound ? 404 : error instanceof Conflict ? 409 : error instanceof TypeError || error instanceof SyntaxError ? 400 : 500;
      return [status, { error: error instanceof Error ? error.message : String(error) }] as const;
    })
    .then(([status, body]) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
});
server.listen(port, () => console.log(`controller listening on ${port}`));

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
