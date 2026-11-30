import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { IdReusePolicy, StopType } from "@superdurable/dex";
import { startApplication } from "./app.js";
import { ACCOUNTS, accountFlowId, accountFor, translationNumberOf, type AccountStats, type TranslationRequest } from "./domain.js";
import { translationState, translationVendorJobId } from "./translation-flow.js";

/**
 * Minimal controller (no UI). Endpoints:
 *   POST /submissions                {customerId, documentName, targetLanguage} -> {submissionNumber, account}
 *   GET  /submissions/:number        submission status (offering / accepted)
 *   GET  /translations/:number       translation status
 *   POST /translations/:number/stop  stop that translation
 *   POST /accounts/:account/close    close the account's current intake
 *   GET  /accounts                   waiting / translating per account
 */
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const vendorUrl = process.env.DEX_TEST_SERVICES_URL;
if (!vendorUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
const port = Number(process.env.PORT ?? 8080);
const blobDirectory = process.env.BLOB_DIR ?? ".data/blob";
mkdirSync(blobDirectory, { recursive: true });

const app = await startApplication({ serverAddress, vendorUrl, blobDirectory });
const { client } = app;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
}
const isNotFound = (e: unknown): boolean => e instanceof Error && /not.?found/i.test(`${e.name} ${e.message}`);

async function accountStats(account: string): Promise<AccountStats> {
  const closed: AccountStats = { account, state: "closed", waiting: 0, translating: 0 };
  try {
    const info = await client.describeFlow(accountFlowId(account));
    if (info.status !== "running") return closed;
    return await client.invokeRPC(app.accountFlow.getAccountStats, accountFlowId(account));
  } catch (e) {
    if (isNotFound(e)) return closed;
    throw e;
  }
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const method = req.method ?? "GET";

  if (method === "POST" && parts.length === 1 && parts[0] === "submissions") {
    const body = await readJson(req);
    const { customerId, documentName, targetLanguage } = body as Record<string, string>;
    if (!customerId || !documentName || !targetLanguage) return send(res, 400, { error: "customerId, documentName, targetLanguage required" });
    const submissionNumber = `S-${randomUUID()}`;
    const request: TranslationRequest = {
      submissionNumber, customerId, documentName, targetLanguage, account: accountFor(customerId), returns: 0,
    };
    await client.startFlow(app.submissionFlow, submissionNumber, request, {
      requestId: submissionNumber, idReusePolicy: IdReusePolicy.DISALLOW,
    });
    return send(res, 202, { submissionNumber, translationNumber: translationNumberOf(submissionNumber), account: request.account });
  }
  if (method === "GET" && parts[0] === "submissions" && parts.length === 2) {
    const info = await client.describeFlow(parts[1]!);
    return send(res, 200, { submissionNumber: parts[1], translationNumber: translationNumberOf(parts[1]!), offering: info.status === "running", status: info.status });
  }
  if (method === "GET" && parts[0] === "translations" && parts.length === 2) {
    const number = parts[1]!;
    try {
      const info = await client.describeFlow(number);
      const [state, vendorJobId] = await client.getAttributes(number, translationState, translationVendorJobId);
      return send(res, 200, { translationNumber: number, status: info.status, state, vendorJobId });
    } catch (e) {
      if (!isNotFound(e)) throw e;
      return send(res, 404, { translationNumber: number, error: "not started yet or unknown" });
    }
  }
  if (method === "POST" && parts[0] === "translations" && parts[2] === "stop") {
    await client.stopFlow(parts[1]!, { type: StopType.CANCEL, reason: "stopped by operator" });
    return send(res, 200, { stopped: parts[1] });
  }
  if (method === "POST" && parts[0] === "accounts" && parts[2] === "close") {
    const account = parts[1]!;
    if (!ACCOUNTS.includes(account)) return send(res, 404, { error: "unknown account" });
    try {
      const closing = await client.invokeRPC(app.accountFlow.closeIntake, accountFlowId(account));
      return send(res, 200, { account, closing });
    } catch (e) {
      if (!isNotFound(e)) throw e;
      return send(res, 200, { account, closing: false, note: "account is already closed" });
    }
  }
  if (method === "GET" && parts.length === 1 && parts[0] === "accounts") {
    return send(res, 200, await Promise.all(ACCOUNTS.map(accountStats)));
  }
  send(res, 404, { error: "not found" });
}

const server = createServer((req, res) => {
  route(req, res).catch((e: unknown) => send(res, 500, { error: (e as Error).message }));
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
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
