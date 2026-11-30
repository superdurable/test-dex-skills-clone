import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import {
  type Client, DexServiceError, FlowAlreadyStartedError, FlowClosingError,
  FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, RpcLockConflictError,
} from "@superdurable/dex";
import { gradingJob, gradingResult, hasBeenGraded } from "./grading.js";
import {
  gradingId, key, MAX_GRADING, MAX_WAITING, regradingId, sessionId,
  type GradingJob, type Sheet,
} from "./model.js";
import { admissions, initialSession, type MarkingSessionFlow, sessionProgress } from "./session.js";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function isClosed(error: unknown): boolean {
  return error instanceof FlowClosingError ||
    error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError;
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 128 ||
      /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new HttpError(400, "invalid_input", `${field} must be a nonempty string of at most 128 bytes`);
  }
  return value;
}

function parseSheet(value: unknown): Sheet {
  if (!value || typeof value !== "object") {
    throw new HttpError(400, "invalid_input", "A sheet must include sheet_id and candidate_number");
  }
  const item = value as Partial<Sheet>;
  return {
    sheet_id: requireId(item.sheet_id, "sheet_id"),
    candidate_number: requireId(item.candidate_number, "candidate_number"),
  };
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += Buffer.byteLength(chunk);
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new HttpError(413, "body_too_large", "The JSON body exceeds 2 MiB");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json", "Send a JSON request body");
  }
}

function reply(response: ServerResponse, status: number, body: object): void {
  response.setHeader("Content-Type", "application/json");
  response.statusCode = status;
  response.end(JSON.stringify(body));
}

function jobFor(session: string, sheet: Sheet, requestId: string): GradingJob {
  return {
    ...sheet,
    session_number: session,
    grading_number: key("grading", session, requestId),
    request_id: requestId,
  };
}

export class MarkingController {
  constructor(private readonly client: Client, private readonly sessions: MarkingSessionFlow) {}

  private async admit(id: string, job: GradingJob) {
    // Dex records transactional rejection replies. A new station attempt must recheck capacity.
    const invocationId = randomUUID();
    const deadline = Date.now() + 8_000;
    for (let delay = 10; ; delay = Math.min(delay * 2, 200)) {
      try {
        return (await this.client.invokeRPCWithOptions(this.sessions.admitSheet, id, job, {
          requestId: invocationId,
          loadAttributeMapInstances: [admissions.load(job.request_id)],
        })).result;
      } catch (error) {
        if (!(error instanceof RpcLockConflictError) || Date.now() >= deadline) throw error;
        await pause(delay / 2 + Math.random() * delay);
      }
    }
  }

  private async start(id: string, jobs: readonly GradingJob[], requestId: string, reuse: IdReusePolicy) {
    const { starting, attributes } = initialSession(jobs);
    await this.client.startFlow(this.sessions, id, starting, {
      requestId,
      attributes,
      idReusePolicy: reuse,
      ignoreAlreadyStarted: true,
    });
  }

  private async submitSheet(session: string, job: GradingJob) {
    try {
      return await this.admit(sessionId(session), job);
    } catch (error) {
      if (!isClosed(error)) throw error;
      // Distinguish a closed session from a session number that was never opened.
      await this.client.describeFlow(sessionId(session));
      throw new HttpError(410, "session_ended", "The marking session has ended");
    }
  }

  private async readGrading(number: string) {
    const id = gradingId(number);
    for (let attempt = 0; attempt < 5; attempt++) {
      const run = await this.client.describeFlow(id);
      const [job, grade, history] = await this.client.getAttributes(id, gradingJob, gradingResult, hasBeenGraded);
      const latest = await this.client.describeFlow(id);
      if (run.runId !== latest.runId || run.status !== latest.status) continue;
      if (!job) throw new Error("Missing grading job data");
      return {
        job,
        grade,
        previouslyGraded: history?.value === true,
        runId: latest.runId,
        status: grade?.status ?? (latest.status === "running" ? "being_graded" : "failed"),
      };
    }
    throw new HttpError(503, "grading_changed", "Grading state changed during lookup. Try again.");
  }

  private async submitRegrade(job: GradingJob) {
    try {
      return await this.admit(sessionId(job.session_number), job);
    } catch (error) {
      if (!isClosed(error)) throw error;
      // A clean close has drained all original slots before regrading can use a new dispatcher.
      const [progress] = await this.client.getAttributes(sessionId(job.session_number), sessionProgress);
      if (progress?.status !== "ended") {
        throw new HttpError(503, "session_unavailable", "The marking session is unavailable. Try again.");
      }
    }

    const id = regradingId(job.session_number);
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        return await this.admit(id, job);
      } catch (error) {
        if (!isClosed(error)) throw error;
      }

      try {
        await this.start(id, [job], job.request_id, IdReusePolicy.ALLOW_IF_NOT_RUNNING);
        return "accepted";
      } catch (error) {
        if (!(error instanceof FlowAlreadyStartedError) && !(error instanceof FlowClosingError)) throw error;
        await pause(10 + Math.random() * 30);
      }
    }
    throw new HttpError(503, "dispatcher_busy", "The regrading dispatcher is busy. Try again.");
  }

  private replyAdmission(response: ServerResponse, result: string, job: GradingJob): void {
    if (result === "full") {
      response.setHeader("Retry-After", "1");
      throw new HttpError(429, "session_full", "The waiting queue is full. Send the sheet again later.");
    }
    if (result === "busy") {
      response.setHeader("Retry-After", "1");
      throw new HttpError(409, "grading_busy", "This grading number is still in use. Try again later.");
    }
    reply(response, 202, { grading_number: job.grading_number, sheet_id: job.sheet_id });
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      const parts = path.split("/").slice(1).map(decodeURIComponent);
      const [resource, rawNumber, action] = parts;
      const method = request.method;

      if (resource === "sessions" && parts.length === 2 && method === "POST") {
        const number = requireId(rawNumber, "session_number");
        const input = await readJson(request) as { sheets?: unknown } | null;
        if (!Array.isArray(input?.sheets) || input.sheets.length === 0) {
          throw new HttpError(400, "invalid_input", "Provide a nonempty sheets array");
        }
        if (input.sheets.length > MAX_GRADING + MAX_WAITING) {
          throw new HttpError(429, "session_full", "Send a first batch of at most 2,010 sheets and retry the rest later");
        }
        const sheets = input.sheets.map(parseSheet);
        const requestId = key("open", number, sheets);
        const jobs = sheets.map((sheet, index) => jobFor(number, sheet, key(requestId, index)));
        try {
          await this.start(sessionId(number), jobs, requestId, IdReusePolicy.DISALLOW);
        } catch (error) {
          if (!(error instanceof FlowAlreadyStartedError)) throw error;
          const [progress] = await this.client.getAttributes(sessionId(number), sessionProgress);
          if (progress?.status === "ended") {
            throw new HttpError(410, "session_ended", "The marking session has ended");
          }
          throw new HttpError(409, "session_exists", "The marking session has already started");
        }
        reply(response, 202, {
          session_number: number,
          sheets: jobs.map(({ sheet_id, grading_number }) => ({ sheet_id, grading_number })),
        });
      } else if (resource === "sessions" && parts.length === 3 && action === "sheets" && method === "POST") {
        const number = requireId(rawNumber, "session_number");
        const sheet = parseSheet(await readJson(request));
        const token = request.headers["idempotency-key"] ?? randomUUID();
        const requestId = key("submit", number, requireId(token, "Idempotency-Key"), sheet);
        const job = jobFor(number, sheet, requestId);
        this.replyAdmission(response, await this.submitSheet(number, job), job);
      } else if (resource === "sessions" && parts.length === 2 && method === "GET") {
        const number = requireId(rawNumber, "session_number");
        const [progress] = await this.client.getAttributes(sessionId(number), sessionProgress);
        if (!progress) throw new Error("Missing session progress");
        reply(response, 200, progress);
      } else if (resource === "grading" && parts.length === 2 && method === "GET") {
        const number = requireId(rawNumber, "grading_number");
        const { job, grade, status, runId } = await this.readGrading(number);
        reply(response, 200, {
          grading_number: number,
          session_number: job.session_number,
          sheet_id: job.sheet_id,
          candidate_number: job.candidate_number,
          run_id: runId,
          status,
          ...(grade?.status === "graded" ? { score: grade.score } : {}),
          ...(grade?.status === "failed" ? { error: grade.error } : {}),
          ...(status === "failed" && !grade ? { error: "Grading run closed without a result" } : {}),
        });
      } else if (resource === "grading" && parts.length === 3 && action === "regrade" && method === "POST") {
        const number = requireId(rawNumber, "grading_number");
        const { job, status, runId, previouslyGraded } = await this.readGrading(number);
        if (status === "being_graded") {
          throw new HttpError(409, "grading_busy", "This grading run is in progress. Try again later.");
        }
        const regrade: GradingJob = {
          ...job,
          request_id: key("regrade", number, runId),
          previous_run_id: runId,
          previously_graded: previouslyGraded,
        };
        this.replyAdmission(response, await this.submitRegrade(regrade), regrade);
      } else {
        throw new HttpError(404, "not_found", "No such endpoint");
      }
    } catch (error) {
      if (error instanceof HttpError) {
        reply(response, error.status, { error: error.message, code: error.code });
      } else if (error instanceof URIError) {
        reply(response, 400, { error: "Invalid URL path", code: "invalid_input" });
      } else if (error instanceof FlowNotFoundError) {
        reply(response, 404, { error: "No such session or grading number", code: "not_found" });
      } else {
        console.error(error);
        const unavailable = error instanceof DexServiceError;
        if (unavailable) response.setHeader("Retry-After", "1");
        reply(response, unavailable ? 503 : 500, {
          error: unavailable ? "Dex is temporarily unavailable. Try again later." : "Unexpected controller failure",
          code: unavailable ? "try_again" : "internal_error",
        });
      }
    }
  }

  server() {
    return createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => {
        console.error(error);
        response.destroy();
      });
    });
  }
}
