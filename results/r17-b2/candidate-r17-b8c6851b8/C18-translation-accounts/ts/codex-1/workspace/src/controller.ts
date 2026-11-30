import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  DexServiceError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  InitialAttribute, type Client, type FlowInfo,
} from "@superdurable/dex";
import { accountSummary, initialIntake, intake, type VendorAccount } from "./account.js";
import {
  ACCOUNTS, accountFlowId, accountFor,
  type Account, type DocumentRequest, type SubmissionRequest,
} from "./model.js";
import { submissionState, type TranslationSubmission } from "./submission.js";
import { stopRequested, translationOutcome, translationTicket, type DocumentTranslation } from "./translation.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function readDocument(req: IncomingMessage): Promise<DocumentRequest> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > 16_384) {
      req.resume();
      throw new HttpError(413, "Submission JSON is too large");
    }
    parts.push(part);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new HttpError(400, "Expected a JSON document request");
  }
  if (!parsed || typeof parsed !== "object") throw new HttpError(400, "Expected a JSON object");
  const fields = parsed as Record<string, unknown>;

  function required(field: string, maxLength: number): string {
    const value = fields[field];
    if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
      throw new HttpError(400, `${field} must contain between 1 and ${maxLength} characters`);
    }
    return value;
  }

  return {
    customerId: required("customerId", 256),
    documentName: required("documentName", 1_024),
    targetLanguage: required("targetLanguage", 64),
  };
}

export class TranslationController {
  constructor(
    private readonly client: Client,
    private readonly accountFlow: VendorAccount,
    private readonly submissionFlow: TranslationSubmission,
    private readonly translationFlow: DocumentTranslation,
  ) {}

  async submit(document: DocumentRequest, idempotencyKey?: string) {
    if (idempotencyKey !== undefined && (!idempotencyKey.trim() || idempotencyKey.length > 256)) {
      throw new HttpError(400, "Idempotency-Key must contain between 1 and 256 characters");
    }
    const token = idempotencyKey === undefined
      ? randomUUID().replaceAll("-", "")
      : createHash("sha256").update(JSON.stringify([document.customerId, idempotencyKey])).digest("hex").slice(0, 32);
    const request: SubmissionRequest = {
      ...document,
      account: accountFor(document.customerId),
      submissionNumber: `S-${token}`,
      translationNumber: `T-${token}`,
    };
    const runId = await this.startSubmission(request.submissionNumber, request);
    if (idempotencyKey !== undefined) {
      const [stored] = await this.client.getFlowRunAttributes(request.submissionNumber, runId, submissionState);
      if (!stored || stored.request.documentName !== document.documentName ||
          stored.request.targetLanguage !== document.targetLanguage ||
          stored.request.customerId !== document.customerId) {
        throw new HttpError(409, "Idempotency-Key already belongs to a different submission");
      }
    }
    return { submissionNumber: request.submissionNumber, translationNumber: request.translationNumber, account: request.account };
  }

  private startSubmission(flowId: string, request: SubmissionRequest) {
    return this.client.startFlow(this.submissionFlow, flowId, request, {
      requestId: flowId,
      ignoreAlreadyStarted: true,
      attributes: [InitialAttribute.of(submissionState, { request, admitted: false })],
    });
  }

  async getSubmission(submissionNumber: string) {
    const state = await this.readSubmission(submissionNumber);
    return {
      submissionNumber,
      translationNumber: state.request.translationNumber,
      account: state.request.account,
      status: state.admitted ? "admitted" : "awaiting-admission",
    };
  }

  private async readSubmission(intakeRequestId: string) {
    try {
      const [state] = await this.client.getAttributes(intakeRequestId, submissionState);
      if (state) return state;
    } catch (error) {
      if (!(error instanceof FlowNotFoundError)) throw error;
    }

    // A parked ticket can outlive the retention window of its admission run.
    const accounts = await Promise.all(
      ACCOUNTS.map((account) => this.client.getAttributes(accountFlowId(account), intake)),
    );
    for (const [state] of accounts) {
      const ticket = state?.waiting.find((item) => item.intakeRequestId === intakeRequestId)
        ?? state?.running.find((item) => item.intakeRequestId === intakeRequestId);
      if (ticket) return { request: ticket, admitted: true };
    }
    throw new HttpError(404, "Submission not found");
  }

  private async getJobRun(translationNumber: string, info: FlowInfo) {
    const [ticket, stop, outcome] = await this.client.getFlowRunAttributes(
      translationNumber, info.runId, translationTicket, stopRequested, translationOutcome,
    );
    if (!ticket) throw new HttpError(404, "Translation not found");
    let status: string = info.status;
    if (outcome && "stopped" in outcome) status = "stopped";
    else if (outcome && "result" in outcome) status = "translated";
    else if (outcome && "error" in outcome) status = "failed";
    else if (info.status === "running" && stop) status = "stopping";
    return { ticket, status, outcome };
  }

  async getTranslation(translationNumber: string) {
    let info: FlowInfo;
    try {
      info = await this.client.describeFlow(translationNumber);
    } catch (error) {
      if (!(error instanceof FlowNotFoundError)) throw error;
      const submission = await this.getSubmission(`S-${translationNumber.slice(2)}`);
      return { ...submission, status: submission.status === "admitted" ? "queued" : submission.status };
    }
    const { ticket, status, outcome } = await this.getJobRun(translationNumber, info);
    return {
      translationNumber,
      submissionNumber: ticket.submissionNumber,
      account: ticket.account,
      runId: info.runId,
      status,
      result: outcome && "result" in outcome ? outcome.result : undefined,
      error: outcome && "error" in outcome ? outcome.error : undefined,
    };
  }

  async stopTranslation(translationNumber: string) {
    const info = await this.client.describeFlow(translationNumber);
    if (info.status === "running") {
      try {
        if (await this.client.invokeRPC(this.translationFlow.stop, translationNumber, info.runId)) {
          return { translationNumber, status: "stop-requested" };
        }
      } catch (error) {
        if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) throw error;
      }
    }
    throw new HttpError(409, "Translation run has already finished");
  }

  async retryTranslation(translationNumber: string) {
    const info = await this.client.describeFlow(translationNumber);
    if (info.status === "running" || info.status === "completed") {
      throw new HttpError(409, "Retry requires a failed or stopped translation");
    }
    const { ticket } = await this.getJobRun(translationNumber, info);
    const intakeRequestId = `retry-${translationNumber}-${info.runId}`;
    await this.startSubmission(intakeRequestId, {
      account: ticket.account,
      submissionNumber: ticket.submissionNumber,
      translationNumber,
      customerId: ticket.customerId,
      documentName: ticket.documentName,
      targetLanguage: ticket.targetLanguage,
      previousRunId: info.runId,
    });
    return { translationNumber, intakeRequestId, status: "retry-requested" };
  }

  async getAccount(account: Account) {
    const [state] = await this.client.getAttributes(accountFlowId(account), intake);
    return accountSummary(account, state ?? initialIntake());
  }

  getAccounts() {
    return Promise.all(ACCOUNTS.map((account) => this.getAccount(account)));
  }

  closeAccount(account: Account) {
    return this.client.invokeRPC(this.accountFlow.closeIntake, accountFlowId(account));
  }
}

export function httpController(controller: TranslationController) {
  async function dispatch(req: IncomingMessage, response: ServerResponse) {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const get = req.method === "GET";
    const post = req.method === "POST";
    if (get && path === "/health") return reply(response, 200, { status: "ready" });
    if (post && path === "/submissions") {
      const key = req.headers["idempotency-key"];
      if (Array.isArray(key)) throw new HttpError(400, "Send one Idempotency-Key");
      return reply(response, 202, await controller.submit(await readDocument(req), key));
    }

    const submission = /^\/submissions\/(S-[0-9a-f]{32})$/.exec(path);
    if (get && submission) return reply(response, 200, await controller.getSubmission(submission[1]));

    const retry = /^\/intake-requests\/(retry-T-[0-9a-f]{32}-[0-9a-f-]{36})$/.exec(path);
    if (get && retry) return reply(response, 200, await controller.getSubmission(retry[1]));

    const translation = /^\/translations\/(T-[0-9a-f]{32})(?:\/(stop|retry))?$/.exec(path);
    if (translation) {
      const [, number, action] = translation;
      if (get && !action) return reply(response, 200, await controller.getTranslation(number));
      if (post && action === "stop") return reply(response, 202, await controller.stopTranslation(number));
      if (post && action === "retry") return reply(response, 202, await controller.retryTranslation(number));
    }

    if (get && path === "/accounts") return reply(response, 200, await controller.getAccounts());
    const account = /^\/accounts\/(account-[1-4])(?:\/(close))?$/.exec(path);
    if (account) {
      if (get && !account[2]) return reply(response, 200, await controller.getAccount(account[1] as Account));
      if (post && account[2] === "close") return reply(response, 200, await controller.closeAccount(account[1] as Account));
    }
    throw new HttpError(404, "Route not found");
  }

  return createServer((req, response) => {
    dispatch(req, response).catch((error: unknown) => {
      if (error instanceof HttpError) return reply(response, error.status, { error: error.message });
      if (error instanceof FlowNotFoundError) return reply(response, 404, { error: "Record not found" });
      console.error(error);
      if (error instanceof DexServiceError) return reply(response, 503, { error: "Dex request is temporarily unavailable" });
      return reply(response, 500, { error: "Unexpected controller error" });
    });
  });
}

function reply(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}
