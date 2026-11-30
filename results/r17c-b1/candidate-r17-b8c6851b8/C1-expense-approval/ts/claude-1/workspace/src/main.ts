import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { startApplication } from "./app.js";
import type { Role } from "./claim-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const payrollUrl = process.env.DEX_TEST_SERVICES_URL;
if (!payrollUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const port = Number(process.env.PORT ?? 3000);

const app = await startApplication(serverAddress, payrollUrl);

async function readJson(request: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

const roles = new Set(["manager", "finance-director"]);

// POST /claims                         {claimNumber, employee, manager, amountUsd, description}
// POST /claims/:number/decisions       {role: "manager"|"finance-director", approved, comment?, actor?}
// GET  /claims/:number
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (request.method === "POST" && parts.length === 1 && parts[0] === "claims") {
      const b = await readJson(request);
      if (![b.claimNumber, b.employee, b.manager, b.description].every((v) => typeof v === "string" && v !== "")
        || typeof b.amountUsd !== "number" || !(b.amountUsd > 0)) {
        return send(response, 400, { error: "claimNumber, employee, manager, description (strings) and positive amountUsd are required" });
      }
      await app.submit({ claimNumber: b.claimNumber, employee: b.employee, manager: b.manager, amountUsd: b.amountUsd, description: b.description });
      return send(response, 202, { claimNumber: b.claimNumber });
    }
    if (parts[0] === "claims" && parts.length === 2 && request.method === "GET") {
      const view = await app.get(parts[1]!);
      return view ? send(response, 200, view) : send(response, 404, { error: "claim not found" });
    }
    if (parts[0] === "claims" && parts.length === 3 && parts[2] === "decisions" && request.method === "POST") {
      const b = await readJson(request);
      if (!roles.has(b.role) || typeof b.approved !== "boolean") {
        return send(response, 400, { error: "role (manager|finance-director) and approved (boolean) are required" });
      }
      if (!(await app.get(parts[1]!))) return send(response, 404, { error: "claim not found" });
      const result = await app.decide(parts[1]!, {
        role: b.role as Role, approved: b.approved,
        comment: typeof b.comment === "string" ? b.comment : undefined,
        actor: typeof b.actor === "string" ? b.actor : undefined,
      });
      return send(response, result.accepted ? 200 : 409, result);
    }
    send(response, 404, { error: "not found" });
  } catch (error) {
    send(response, 500, { error: String(error) });
  }
});
server.listen(port, () => console.log(`controller listening on ${port}`));

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    server.close();
    void app.stop().finally(() => process.exit(0));
  });
}
