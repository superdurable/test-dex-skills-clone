import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { TravelController } from "./controller.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 8080);
const controller = await TravelController.start(serverAddress, process.env.BLOB_CACHE_DIR);

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}
function send(res: ServerResponse, status: number, v: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(v));
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const q = url.searchParams;
    const route = `${req.method} ${url.pathname}`;
    const b = req.method === "POST" ? await body(req) : {};
    const emp = String(b.employee ?? q.get("employee") ?? "");
    if (!emp) return send(res, 400, { error: "employee required" });
    switch (route) {
      case "POST /conversation": return send(res, 200, { runId: await controller.open(emp) });
      case "POST /message": return send(res, 200, { id: await controller.sendMessage(emp, String(b.text), b.clientMessageId) });
      case "POST /stop": return send(res, 200, { result: await controller.stopAnswer(emp) });
      case "POST /approve": return send(res, 200, { result: await controller.decide(emp, String(b.requestId), true) });
      case "POST /decline": return send(res, 200, { result: await controller.decide(emp, String(b.requestId), false) });
      case "POST /model": return send(res, 200, { result: await controller.setModel(emp, b.model) });
      case "GET /state": return send(res, 200, await controller.getState(emp));
      case "GET /history": return send(res, 200, await controller.getHistoryPage(emp, q.get("cursor") ?? undefined));
      case "GET /answer": return send(res, 200, await controller.readAnswer(emp, q.get("token") ?? "", Number(q.get("timeoutMs") ?? 15000)));
      default: return send(res, 404, { error: "not found" });
    }
  } catch (e) {
    send(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
});
server.listen(port, () => console.log(`travel assistant controller on :${port} (dex ${serverAddress})`));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { server.close(); void controller.stop().finally(() => process.exit(0)); });
}
