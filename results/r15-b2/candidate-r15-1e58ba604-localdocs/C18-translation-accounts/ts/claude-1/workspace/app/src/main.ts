import http from "node:http";
import { configFromEnv, startApplication } from "./app.js";
import type { Controller } from "./controller.js";

/** Minimal HTTP controller: POST /submissions, GET /submissions/:s, GET|POST /translations/:t[/retry|/stop],
 *  GET /accounts, POST /accounts/:account/close. */
function route(controller: Controller) {
  return async (method: string, path: string, body: any): Promise<unknown> => {
    const p = path.split("/").filter(Boolean);
    if (method === "POST" && p[0] === "submissions" && p.length === 1) return controller.submit(body);
    if (method === "GET" && p[0] === "submissions" && p.length === 2) return controller.getSubmission(p[1]!);
    if (method === "GET" && p[0] === "translations" && p.length === 2) return controller.getTranslation(p[1]!);
    if (method === "POST" && p[0] === "translations" && p[2] === "retry") return controller.retryTranslation(p[1]!);
    if (method === "POST" && p[0] === "translations" && p[2] === "stop") return controller.stopTranslation(p[1]!);
    if (method === "GET" && p[0] === "accounts" && p.length === 1) return controller.accountLoads();
    if (method === "POST" && p[0] === "accounts" && p[2] === "close") return controller.closeAccount(p[1]!);
    throw Object.assign(new Error("not found"), { code: 404 });
  };
}

const app = await startApplication(configFromEnv());
const handle = route(app.controller);
const server = http.createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString();
    const result = await handle(req.method ?? "GET", new URL(req.url ?? "/", "http://x").pathname, text ? JSON.parse(text) : undefined);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  } catch (error: any) {
    res.writeHead(error?.code === 404 ? 404 : 500, { "content-type": "application/json" }).end(JSON.stringify({ error: String(error?.message ?? error) }));
  }
});
const port = Number(process.env.PORT ?? 8080);
server.listen(port, () => console.log(`controller listening on ${port}`));

async function shutdown() {
  server.close(); // stop admitting requests, then Worker, Client, cache
  await app.stop();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
