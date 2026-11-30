import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError, FlowAlreadyStartedError, FlowClosingError, IdReusePolicy, InitialAttribute,
  RpcLockConflictError, type Client,
} from "@superdurable/dex";
import { intakeId, intakeState, type AccountIntakeFlow } from "./account-flow.js";
import { initialJobAttributes, jobOrder, type TranslationJobFlow } from "./job-flow.js";
import { accounts, assignAccount, isMissing, type Account, type DocumentInput } from "./model.js";
import { submissionOrder, type TranslationSubmissionFlow } from "./submission-flow.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function send(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

async function readDocument(request: IncomingMessage): Promise<DocumentInput> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 16_384) {
      request.resume();
      throw new HttpError(413, "Document fields exceed the request limit");
    }
    chunks.push(chunk);
  }
  let body: Partial<DocumentInput> | null;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Expected a JSON object");
  }
  const fields = ["customer_id", "document_name", "target_language"] as const;
  for (const field of fields) {
    const value = body?.[field];
    if (typeof value !== "string" || !value.trim() || value.length > 4096) {
      throw new HttpError(400, `Invalid ${field}`);
    }
  }
  return {
    customer_id: body!.customer_id!, document_name: body!.document_name!, target_language: body!.target_language!,
  };
}

async function retryLocked<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError) || attempt >= 14) throw error;
      await delay(Math.min(10 * 2 ** attempt, 250) + Math.random() * 20);
    }
  }
}

export function createController(
  client: Client, submissionFlow: TranslationSubmissionFlow, jobFlow: TranslationJobFlow, accountFlow: AccountIntakeFlow,
) {
  async function submit(request: IncomingMessage) {
    const document = await readDocument(request);
    const key = request.headers["idempotency-key"];
    if (key !== undefined && (typeof key !== "string" || !key.trim() || key.length > 256)) {
      throw new HttpError(400, "Invalid Idempotency-Key");
    }
    const suffix = key === undefined ? randomUUID() : createHash("sha256").update(key).digest("hex");
    const order = {
      ...document, account: assignAccount(document.customer_id),
      submission_number: `S-${suffix}`, translation_number: `T-${suffix}`,
    };
    try {
      await client.startFlow(submissionFlow, order.submission_number, undefined, {
        requestId: order.submission_number,
        attributes: [InitialAttribute.of(submissionOrder, order)],
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      const [existing] = await client.getAttributes(order.submission_number, submissionOrder);
      if (!existing || existing.customer_id !== order.customer_id ||
          existing.document_name !== order.document_name || existing.target_language !== order.target_language) {
        throw new HttpError(409, "Idempotency-Key was used for a different submission");
      }
    }
    return {
      submission_number: order.submission_number, translation_number: order.translation_number, account: order.account,
    };
  }

  async function readAccount(account: Account) {
    try {
      const [state] = await client.getAttributes(intakeId(account), intakeState);
      if (state) return { account, mode: state.mode, waiting: state.waiting.length, running: state.running.length };
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return { account, mode: "closed", waiting: 0, running: 0 };
  }

  async function closeAccount(account: Account) {
    try {
      const current = await client.describeFlow(intakeId(account));
      if (current.status !== "running") return { mode: "closed" };
      return await retryLocked(() => client.invokeRPC(accountFlow.closeIntake, current.flowId, current.runId));
    } catch (error) {
      if (isMissing(error) || error instanceof FlowClosingError) return { mode: "closed" };
      throw error;
    }
  }

  async function retryJob(translationNumber: string) {
    const current = await client.describeFlow(translationNumber);
    const [order] = await client.getAttributes(translationNumber, jobOrder);
    if (!order) throw new HttpError(404, "Translation not found");
    if (current.status === "running" || current.status === "completed") {
      throw new HttpError(409, "Retry requires a failed or stopped translation");
    }
    try {
      const runId = await client.startFlow(jobFlow, translationNumber, undefined, {
        requestId: `retry-after-${current.runId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED,
        attributes: initialJobAttributes(order),
      });
      return { translation_number: translationNumber, run_id: runId };
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) throw new HttpError(409, "Translation already has a newer run");
      throw error;
    }
  }

  return createServer(async (request, response) => {
    const path = (request.url ?? "").split("?", 1)[0];
    const method = request.method;
    try {
      if (method === "GET" && path === "/health") return send(response, 200, { ready: true });
      if (method === "POST" && path === "/submissions") return send(response, 202, await submit(request));
      if (method === "GET" && path === "/accounts") {
        return send(response, 200, await Promise.all(accounts.map(readAccount)));
      }
      const accountPath = /^\/accounts\/(account-[1-4])(\/close)?$/.exec(path);
      if (accountPath) {
        const account = accountPath[1] as Account;
        if (method === "GET" && !accountPath[2]) return send(response, 200, await readAccount(account));
        if (method === "POST" && accountPath[2]) return send(response, 202, await closeAccount(account));
      }
      const submission = /^\/submissions\/(S-[a-f0-9-]+)$/.exec(path)?.[1];
      if (method === "GET" && submission) {
        const [order] = await client.getAttributes(submission, submissionOrder);
        if (!order) throw new HttpError(404, "Submission not found");
        const state = await client.describeFlow(submission);
        return send(response, 200, { ...order, status: state.status });
      }
      const translation = /^\/translations\/(T-[a-f0-9-]+)(?:\/(stop|retry))?$/.exec(path);
      if (translation) {
        const [, number, action] = translation;
        if (method === "POST" && action === "retry") return send(response, 202, await retryJob(number));
        if (method === "POST" && action === "stop") {
          const current = await client.describeFlow(number);
          if (current.status !== "running") throw new HttpError(409, "Translation has already ended");
          try {
            const result = await retryLocked(() => client.invokeRPC(jobFlow.stopJob, number, current.runId));
            if (result.accepted) return send(response, 202, result);
          } catch (error) {
            if (!isMissing(error) && !(error instanceof FlowClosingError)) throw error;
          }
          throw new HttpError(409, "Translation has already ended");
        }
        if (method === "GET" && !action) {
          const current = await client.describeFlow(number);
          const { order, progress } = await client.invokeRPC(jobFlow.readJob, number, current.runId);
          if (!order) throw new HttpError(404, "Translation not found");
          return send(response, 200, { ...order, ...progress, run_id: current.runId, status: current.status });
        }
      }
      throw new HttpError(404, "Route not found");
    } catch (error) {
      if (error instanceof HttpError) return send(response, error.status, { error: error.message });
      if (isMissing(error)) return send(response, 404, { error: "Flow not found" });
      if (error instanceof DexServiceError) {
        console.error(error);
        return send(response, 503, { error: "Dex could not complete the request" });
      }
      console.error(error);
      return send(response, 500, { error: "Unexpected controller error" });
    }
  });
}
