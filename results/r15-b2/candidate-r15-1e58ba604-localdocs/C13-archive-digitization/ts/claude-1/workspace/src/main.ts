import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApplication } from "./app.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);
const blobDir = process.env.BLOB_CACHE_DIR ?? mkdtempSync(join(tmpdir(), "digitization-blobs-"));
const app = await startApplication(serverAddress, blobDir);

function send(res: http.ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
}
async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

// POST /digitizations {collectionId, boxCount} | POST /digitizations/:id/stop | GET /digitizations/:id
const server = http.createServer(async (req, res) => {
  try {
    const parts = new URL(req.url ?? "/", "http://x").pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "digitizations") return send(res, 404, { error: "not found" });
    if (req.method === "POST" && parts.length === 1) {
      const { collectionId, boxCount } = await readJson(req);
      if (typeof collectionId !== "string" || !collectionId || !Number.isInteger(boxCount) || boxCount < 0 || boxCount > 2000) {
        return send(res, 400, { error: "collectionId (string) and boxCount (0..2000) required" });
      }
      await app.start(collectionId, boxCount);
      return send(res, 202, { collectionId });
    }
    if (req.method === "POST" && parts.length === 3 && parts[2] === "stop") {
      return send(res, 200, { stopRequested: await app.stop(parts[1]) });
    }
    if (req.method === "GET" && parts.length === 2) return send(res, 200, await app.status(parts[1]));
    send(res, 404, { error: "not found" });
  } catch (e) { send(res, 500, { error: String(e) }); }
});
server.listen(port, "127.0.0.1", () => console.log(`controller on ${port}`));
const shutdown = () => { server.close(); void app.stopApp().then(() => process.exit(0)); };
process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
