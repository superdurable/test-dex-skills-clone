import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, InitialAttribute, RpcLockConflictError,
} from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { accountState, emptyAccount, VendorAccountFlow } from "./account.js";
import { accountFor, accounts, documentRequest } from "./domain.js";
import type { Account, Document } from "./domain.js";
import { documentAttribute, progress, stopRequested, TranslationJobFlow } from "./translation.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > 64 * 1024) {
      request.resume();
      throw new HttpError(413, "Request body exceeds 64 KiB");
    }
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

function idempotencyKey(request: IncomingMessage): string | undefined {
  const key = request.headers["idempotency-key"];
  if (key === undefined) return undefined;
  if (typeof key !== "string" || !key.trim() || key.length > 256) {
    throw new HttpError(400, "Invalid Idempotency-Key header");
  }
  return key;
}

async function onLockConflict<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError) || attempt >= 10) throw error;
      await delay(10 * attempt);
    }
  }
}

export function createController(client: Client, accountFlow: VendorAccountFlow, translation: TranslationJobFlow) {
  async function submit(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readBody(request);
    let input;
    try {
      input = documentRequest(body);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new HttpError(400, error.message);
    }

    const key = idempotencyKey(request);
    const identity = key === undefined ? randomUUID().replaceAll("-", "") : digest(key);
    const document: Document = {
      ...input,
      account: accountFor(input.customer_id),
      submission_number: "S-" + identity,
      translation_number: "T-" + identity,
    };
    await client.startFlow(translation, document.translation_number,
      { document, number: 1, round: 0, delayMs: 0 }, {
        requestId: "submit-" + digest(JSON.stringify(document)),
        ignoreAlreadyStarted: true,
        attributes: [
          InitialAttribute.of(documentAttribute, document),
          InitialAttribute.of(progress, { status: "awaiting_account", number: 1 }),
        ],
      });
    send(response, 202, {
      submission_number: document.submission_number,
      translation_number: document.translation_number,
      account: document.account,
    });
  }

  async function getJob(response: ServerResponse, translationNumber: string): Promise<void> {
    const [document, current, stopped] = await client.getAttributes(
      translationNumber, documentAttribute, progress, stopRequested,
    );
    if (!document || !current) throw new HttpError(404, "Translation not found");
    const { number, ...outcome } = current;
    const active = current.status === "awaiting_account" || current.status === "queued" || current.status === "running";
    send(response, 200, {
      ...document,
      ...outcome,
      status: stopped && active ? "stopping" : current.status,
      attempt: number,
    });
  }

  async function getAccount(account: Account) {
    const [state] = await client.getAttributes(account, accountState);
    const { intake, waiting, running } = state ?? emptyAccount;
    return { account, intake, waiting: waiting.length, running: running.length };
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const method = request.method;
    if (method === "POST" && path === "/submissions") return submit(request, response);
    if (method === "GET" && path === "/health") return send(response, 200, { status: "ready" });

    const submission = /^\/submissions\/S-([0-9a-f]{32}|[0-9a-f]{64})$/.exec(path);
    if (method === "GET" && submission) return getJob(response, "T-" + submission[1]);

    const job = /^\/translations\/(T-(?:[0-9a-f]{32}|[0-9a-f]{64}))(?:\/(stop|retry))?$/.exec(path);
    if (job) {
      const id = job[1]!;
      const action = job[2];
      if (method === "GET" && !action) return getJob(response, id);
      if (method === "POST" && action) {
        const key = idempotencyKey(request) ?? randomUUID();
        const rpc = action === "stop" ? translation.stop : translation.retry;
        const accepted = await onLockConflict(() => client.invokeRPCWithOptions(
          rpc, id, { requestId: action + "-" + digest(key) },
        ));
        if (!accepted) throw new HttpError(409, "Translation is not eligible for " + action);
        return send(response, 202, { translation_number: id, accepted });
      }
    }

    if (method === "GET" && path === "/accounts") {
      return send(response, 200, await Promise.all(accounts.map(getAccount)));
    }
    const accountPath = /^\/accounts\/(account-[1-4])(?:\/(close))?$/.exec(path);
    if (accountPath) {
      const account = accountPath[1] as Account;
      if (method === "GET" && !accountPath[2]) return send(response, 200, await getAccount(account));
      if (method === "POST" && accountPath[2]) {
        const key = idempotencyKey(request) ?? randomUUID();
        const closed = await onLockConflict(() => client.invokeRPCWithOptions(
          accountFlow.closeIntake, account, { requestId: "close-" + digest(key) },
        ));
        return send(response, 200, { account, intake: closed ? "closed" : "draining" });
      }
    }
    throw new HttpError(404, "Route not found");
  }

  return createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      if (error instanceof HttpError) return send(response, error.status, { error: error.message });
      if (error instanceof FlowAlreadyStartedError) {
        return send(response, 409, { error: "Idempotency-Key already used for another submission" });
      }
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return send(response, 404, { error: "Record not found" });
      }
      if (error instanceof DexServiceError) {
        console.error(error.operation, error.code);
        return send(response, 503, { error: "Dex operation unavailable" });
      }
      console.error(error);
      send(response, 500, { error: "Internal error" });
    });
  });
}
