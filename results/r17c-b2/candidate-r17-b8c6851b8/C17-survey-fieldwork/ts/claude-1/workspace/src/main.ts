import { createServer } from "node:http";
import { startDexApplication } from "./app.js";
import { Controller, ControllerError } from "./controller.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);

const app = await startDexApplication(serverAddress);
const controller = new Controller(app.client, app.studyFlow, app.fieldworkFlow);

async function body(req: import("node:http").IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url ?? "/", "http://x").pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const m = req.method;
    let result: unknown;
    if (m === "POST" && path.join("/") === "studies") result = await controller.startStudy(await body(req));
    else if (m === "GET" && path[0] === "studies" && path[2] === "report") result = await controller.getReport(path[1]);
    else if (m === "GET" && path[0] === "studies" && path.length === 2) result = await controller.getStudy(path[1]);
    else if (m === "POST" && path.join("/") === "fieldwork") {
      const b = await body(req);
      result = await controller.startFieldwork(b, b.requestId);
    } else if (m === "GET" && path[0] === "fieldwork" && path.length === 2) result = await controller.getFieldwork(path[1]);
    else if (m === "POST" && path[0] === "fieldwork" && path[2] === "stop") {
      const b = await body(req);
      result = await controller.stopFieldwork(path[1], b.reason, b.requestId);
    } else if (m === "POST" && path[0] === "fieldwork" && path[2] === "retry") {
      const b = await body(req);
      result = await controller.retryFieldwork(path[1], b.requestId);
    } else throw new ControllerError(404, "no such route");
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
  } catch (error) {
    const status = error instanceof ControllerError ? error.status : error instanceof SyntaxError ? 400 : 500;
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: String((error as Error).message) }));
  }
});
server.listen(port, () => console.log(`controller listening on ${port}`));

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    server.close();
    app.stop().finally(() => process.exit(0));
  });
}
