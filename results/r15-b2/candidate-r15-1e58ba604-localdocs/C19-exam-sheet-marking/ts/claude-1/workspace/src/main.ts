import { createServer } from "node:http";
import { MarkingController } from "./controller.js";
import { startApp } from "./registry.js";
import type { SheetInput } from "./models.js";

/**
 * Starts the Worker and a minimal JSON HTTP controller (no UI):
 *   POST /sessions/:session            body {"sheets":[{"sheetId","candidateNumber"}]}  start a session
 *   POST /sessions/:session/sheets     body {"sheets":[...]}                            a station sends sheets
 *   GET  /sessions/:session                                                             graded/grading/waiting
 *   GET  /sessions/:session/sheets/:id                                                  one sheet
 */
const app = await startApp();
const controller = new MarkingController(app.client, app.sessionFlow);

const readJson = async (req: import("node:http").IncomingMessage): Promise<any> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
};

const server = createServer(async (req, res) => {
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  try {
    const parts = (req.url ?? "/").split("?")[0].split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "sessions" || parts.length < 2) return send(404, { error: "not found" });
    const session = parts[1];
    const sheetList = async (): Promise<SheetInput[]> => (await readJson(req)).sheets ?? [];
    if (req.method === "POST" && parts.length === 2) return send(200, await controller.startSession(session, await sheetList()));
    if (req.method === "POST" && parts[2] === "sheets") {
      const result = await controller.submitSheets(session, await sheetList());
      return send(result.status === "processed" ? 200 : result.status === "session-ended" ? 410 : result.status === "unknown-session" ? 404 : 503, result);
    }
    if (req.method === "GET" && parts.length === 2) {
      const view = await controller.getSession(session);
      return view ? send(200, view) : send(404, { error: "unknown session" });
    }
    if (req.method === "GET" && parts[2] === "sheets" && parts[3]) {
      const sheet = await controller.getSheet(session, parts[3]);
      return sheet ? send(200, sheet) : send(404, { error: "unknown sheet" });
    }
    send(404, { error: "not found" });
  } catch (error: unknown) {
    send(500, { error: String(error) });
  }
});
const port = Number(process.env.PORT ?? 3000);
server.listen(port, "127.0.0.1", () => console.log(`controller listening on ${port}`));
const stop = async () => { server.close(); await app.close(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
