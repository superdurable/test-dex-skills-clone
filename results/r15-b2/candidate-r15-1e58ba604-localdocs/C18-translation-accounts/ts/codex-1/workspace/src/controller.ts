import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  type Client, DexServiceError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, InitialAttribute, RpcLockConflictError,
} from "@superdurable/dex";
import { type AccountFlow, accountCounts, accountFlowId, accountState, emptyAccount, findRun } from "./account.js";
import { type Account, type Job, type TranslationRecord, accountFor, accounts, documentInput, intakeJob } from "./model.js";
import { type SubmissionFlow, intakeStatus } from "./submission.js";
import type { TranslationFlow } from "./translation.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function readDocument(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > 16 * 1024) throw new HttpError(413, "Submission body is too large");
    chunks.push(buffer);
  }
  try {
    return documentInput(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch (error) {
    throw new HttpError(400, error instanceof SyntaxError ? "Expected valid JSON" : (error as Error).message);
  }
}

async function withLockRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError) || attempt >= 7) throw error;
      await delay(Math.min(25 * 2 ** attempt, 400));
    }
  }
}

function reply(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export function createController(
  client: Client,
  accountFlow: AccountFlow,
  submissionFlow: SubmissionFlow,
  translationFlow: TranslationFlow,
) {
  async function startIntake(job: Job) {
    return client.startFlow(submissionFlow, job.intakeId, job, {
      requestId: job.intakeId,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
      attributes: [
        InitialAttribute.of(intakeJob, job),
        InitialAttribute.of(intakeStatus, { status: "offering" }),
      ],
    });
  }

  async function readAccount(account: Account) {
    try {
      const [state] = await client.getAttributes(accountFlowId(account), accountState);
      return accountCounts(account, state ?? emptyAccount);
    } catch (error) {
      if (error instanceof FlowNotFoundError) return accountCounts(account, emptyAccount);
      throw error;
    }
  }

  async function readTranslation(translationNumber: string) {
    const latest = await client.describeFlow(translationNumber);
    const state = await client.invokeRPC(translationFlow.readTranslation, translationNumber, latest.runId);
    const record: TranslationRecord = latest.status !== "running" &&
      ["scheduled", "translating", "stopping"].includes(state.record.status)
      ? { ...state.record, status: latest.status === "cancelled" ? "stopped" : "failed" }
      : state.record;
    return { job: state.job, record, latest };
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const parts = new URL(req.url ?? "/", "http://localhost").pathname.split("/").slice(1);
    const [resource, id, action] = parts;

    if (req.method === "POST" && resource === "submissions" && parts.length === 1) {
      const document = await readDocument(req);
      const id = randomUUID();
      const submissionNumber = `S-${id}`;
      const translationNumber = `T-${id}`;
      const job = { ...document, submissionNumber, translationNumber, intakeId: submissionNumber, account: accountFor(document.customerId) };
      await startIntake(job);
      return reply(res, 202, { submissionNumber, translationNumber, account: job.account });
    }

    if (req.method === "GET" && resource === "submissions" && (id?.startsWith("S-") || id?.startsWith("R-")) && parts.length === 2) {
      const [job, status] = await client.getAttributes(id, intakeJob, intakeStatus);
      if (!job) throw new HttpError(404, "Submission not found");
      return reply(res, 200, {
        submissionNumber: job.submissionNumber, translationNumber: job.translationNumber, account: job.account, ...status,
      });
    }

    if (resource === "translations" && id?.startsWith("T-")) {
      if (req.method === "GET" && parts.length === 2) {
        try {
          const { job, record, latest } = await readTranslation(id);
          return reply(res, 200, { ...job, ...record, dexStatus: latest.status });
        } catch (error) {
          if (!(error instanceof FlowNotFoundError)) throw error;
          const [job, progress] = await client.getAttributes(`S-${id.slice(2)}`, intakeJob, intakeStatus);
          if (!job || !progress || progress.status === "dispatched" || progress.status === "superseded") throw error;
          return reply(res, 200, { ...job, ...progress });
        }
      }

      if (req.method === "POST" && parts.length === 3 && (action === "retry" || action === "stop")) {
        const { job, record, latest } = await readTranslation(id);
        if (action === "retry") {
          if (latest.status === "running" || (record.status !== "failed" && record.status !== "stopped")) {
            throw new HttpError(409, "Retry requires a finished failed or stopped translation");
          }
          const key = createHash("sha256").update(`${id}:${latest.runId}`).digest("hex");
          const intakeId = `R-${key}`;
          await startIntake({ ...job, intakeId, previousRunId: latest.runId });
          return reply(res, 202, { translationNumber: id, retryNumber: intakeId, status: "offering" });
        }

        if (latest.status !== "running") return reply(res, 200, { translationNumber: id, ...record });
        try {
          const stop = await withLockRetry(() => client.invokeRPC(translationFlow.stopTranslation, id, latest.runId));
          return reply(res, stop.status === "stopping" ? 202 : 200, { translationNumber: id, ...stop });
        } catch (error) {
          if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) throw error;
          const closed = await client.invokeRPC(translationFlow.readTranslation, id, latest.runId);
          return reply(res, 200, { translationNumber: id, ...closed.record });
        }
      }
    }

    if (resource === "accounts") {
      if (req.method === "GET" && parts.length === 1) {
        return reply(res, 200, await Promise.all(accounts.map(readAccount)));
      }

      const account = accounts.find(value => value === id);
      if (account && req.method === "GET" && parts.length === 2) return reply(res, 200, await readAccount(account));
      if (account && req.method === "POST" && parts.length === 3 && action === "close") {
        const flowId = accountFlowId(account);
        const latest = await findRun(client, flowId);
        if (latest?.status !== "running") return reply(res, 200, accountCounts(account, emptyAccount));
        try {
          const result = await withLockRetry(() => client.invokeRPC(accountFlow.closeIntake, flowId, latest.runId));
          return reply(res, 202, { account, ...result });
        } catch (error) {
          if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
            return reply(res, 200, accountCounts(account, emptyAccount));
          }
          throw error;
        }
      }
    }

    throw new HttpError(404, "Route not found");
  }

  return createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      if (error instanceof HttpError) return reply(res, error.status, { error: error.message });
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return reply(res, 404, { error: "Job not found" });
      }
      if (error instanceof DexServiceError) {
        console.error(error);
        return reply(res, 503, { error: "Dex could not confirm the operation" });
      }
      console.error(error);
      return reply(res, 500, { error: "Unexpected application error" });
    });
  });
}
