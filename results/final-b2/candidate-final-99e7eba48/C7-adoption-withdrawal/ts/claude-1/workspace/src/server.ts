import { createServer } from "node:http";
import { startAdoptionApplication } from "./bootstrap.js";

const app = await startAdoptionApplication({
  serverAddress: process.env.DEX_SERVER_ADDRESS ?? "localhost:8801",
  blobCacheDirectory: process.env.BLOB_CACHE_DIR ?? ".blob-cache",
});
const { controller } = app;

async function readJson(request: AsyncIterable<Buffer>): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

// POST /applications                      {applicationNumber, applicant, animal}
// GET  /applications/:n
// POST /applications/:n/withdraw          {reason?}
// POST /applications/:n/decision          {decision, counselor, note?}
// POST /visits                            partner visit {visitNumber, applicant, animal}
// POST /visits/:v/stop                    {reason}
const server = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? null));
  };
  try {
    const parts = (req.url ?? "/").split("?")[0].split("/").filter(Boolean);
    const [area, id, action] = parts;
    if (area === "applications" && !id && req.method === "POST") {
      return send(202, await controller.startApplication(await readJson(req)));
    }
    if (area === "applications" && id && !action && req.method === "GET") {
      const state = await controller.getState(id);
      return state ? send(200, state) : send(404, { error: "not found" });
    }
    if (area === "applications" && id && action === "withdraw" && req.method === "POST") {
      return send(200, { result: await controller.withdraw(id, (await readJson(req)).reason) });
    }
    if (area === "applications" && id && action === "decision" && req.method === "POST") {
      return send(200, { result: await controller.decide(id, await readJson(req)) });
    }
    if (area === "visits" && !id && req.method === "POST") {
      await controller.startPartnerVisit(await readJson(req));
      return send(202, {});
    }
    if (area === "visits" && id && action === "stop" && req.method === "POST") {
      return send(200, { result: await controller.stopVisit(id, (await readJson(req)).reason ?? "stopped") });
    }
    send(404, { error: "no such route" });
  } catch (error: unknown) {
    send(500, { error: error instanceof Error ? error.message : "failed" });
  }
});
server.listen(Number(process.env.PORT ?? 8080));

process.on("SIGINT", () => {
  server.close();
  void app.stop().finally(() => process.exit(0));
});
