import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { TravelController } from "./controller.js";

/**
 * Minimal HTTP controller (no UI). Env: DEX_FLOW_SERVICE_ADDRESS (default 127.0.0.1:8801), PORT (default 3000),
 * DEX_TEST_SERVICES_URL (LLM, flights, policy, booking).
 *
 *  POST /employees/:e/start                       start (or attach to) the conversation
 *  POST /employees/:e/messages   {text, messageId?}
 *  POST /employees/:e/stop
 *  POST /employees/:e/approvals  {requestId, approve}
 *  POST /employees/:e/model      {model: "fast"|"careful"}
 *  GET  /employees/:e/state                       status, pending approval, waiting messages, model
 *  GET  /employees/:e/history?before=&limit=      saved history, one page
 *  GET  /employees/:e/live                        text of the answer being written
 *  GET  /employees/:e/stream?token=               long-poll the live Stream
 */
async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : {};
}
const send = (res: ServerResponse, code: number, value: unknown) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};

const controller = await TravelController.start(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801");
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const m = url.pathname.match(/^\/employees\/([A-Za-z0-9._-]+)\/(\w+)$/);
    if (!m) return send(res, 404, { error: "not found" });
    const [, e, action] = m;
    const key = `${req.method} ${action}`;
    switch (key) {
      case "POST start": return send(res, 200, { runId: await controller.startConversation(e) });
      case "POST messages": { const b = await body(req); return send(res, 200, await controller.sendMessage(e, String(b.text ?? ""), b.messageId)); }
      case "POST stop": return send(res, 200, await controller.stop_(e));
      case "POST approvals": { const b = await body(req); return send(res, 200, await controller.decide(e, String(b.requestId), b.approve === true)); }
      case "POST model": { const b = await body(req); return send(res, 200, await controller.setModel(e, String(b.model))); }
      case "GET state": return send(res, 200, await controller.snapshot(e));
      case "GET history": return send(res, 200, await controller.historyPage(e, url.searchParams.has("before") ? Number(url.searchParams.get("before")) : undefined, Number(url.searchParams.get("limit") ?? 50)));
      case "GET live": return send(res, 200, await controller.liveAnswer(e));
      case "GET stream": return send(res, 200, await controller.readLive(e, url.searchParams.get("token") ?? undefined));
      default: return send(res, 404, { error: "not found" });
    }
  } catch (err) {
    send(res, 500, { error: (err as Error).message, type: (err as Error).name });
  }
});
const port = Number(process.env.PORT ?? 3000);
server.listen(port, () => console.log(`travel controller listening on ${port}`));
const shutdown = async () => { server.close(); await controller.stop(); process.exit(0); };
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
