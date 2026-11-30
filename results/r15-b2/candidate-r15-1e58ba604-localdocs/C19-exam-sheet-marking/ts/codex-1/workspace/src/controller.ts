import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, RpcLockConflictError, WorkerInvocationError, type Client,
} from "@superdurable/dex";
import { gradingRequest, gradingResult } from "./grading-job.js";
import { admissionRejection, initialSession, sessionState, type MarkingSession } from "./marking-session.js";
import {
  MAX_GRADING, MAX_WAITING, firstGrade, gradingFlowId, operationId, regradeFlowId,
  sessionFlowId, sessionOfGradingNumber, type GradingRequest, type Sheet,
} from "./model.js";

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "invalid_input", "Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || Buffer.byteLength(value) > 128) {
    throw new HttpError(400, "invalid_input", `${field} must be a nonempty string of at most 128 bytes.`);
  }
  return value;
}

function sheetFromJson(value: unknown): Sheet {
  const input = record(value);
  return {
    sheetId: identifier(input.sheet_id, "sheet_id"),
    candidateNumber: identifier(input.candidate_number, "candidate_number"),
  };
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new HttpError(413, "body_too_large", "Request body exceeds 4 MiB.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json", "Expected a JSON request body.");
  }
}

function respond(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function jobIdentity(job: GradingRequest) {
  return {
    session_number: job.sessionNumber,
    grading_number: job.gradingNumber,
    sheet_id: job.sheetId,
    candidate_number: job.candidateNumber,
    kind: job.kind,
  };
}

function missing(error: unknown) {
  return error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError;
}

export function makeController(client: Client, sessions: MarkingSession) {
  async function startSchedule(flowId: string, jobs: GradingRequest[], mode: "marking" | "regrades", requestId: string) {
    const { active, attributes } = initialSession(jobs, mode);
    return client.startFlow(sessions, flowId, active, {
      idReusePolicy: IdReusePolicy.DISALLOW,
      requestId,
      ignoreAlreadyStarted: true,
      attributes,
    });
  }

  async function admit(flowId: string, job: GradingRequest) {
    const deadline = Date.now() + 10_000;
    for (let pause = 10; ; pause = Math.min(250, pause * 2)) {
      try {
        return await client.invokeRPCWithOptions(sessions.admitSheet, flowId, job, { requestId: job.requestId });
      } catch (error) {
        if (error instanceof WorkerInvocationError) {
          if (error.workerErrorType === admissionRejection.full) return { status: "full" } as const;
          if (error.workerErrorType === admissionRejection.inProgress) return { status: "grading_in_progress" } as const;
        }
        if (error instanceof FlowClosingError) return { status: "ended" } as const;
        if (missing(error)) {
          try {
            const info = await client.describeFlow(flowId);
            if (info.status === "running") throw error;
            return { status: "ended" } as const;
          } catch (readError) {
            if (readError instanceof FlowNotFoundError) return { status: "missing" } as const;
            throw readError;
          }
        }
        if (!(error instanceof RpcLockConflictError)) throw error;
        if (Date.now() >= deadline) throw new HttpError(503, "try_again", "Admission is busy. Retry the request.");
        await delay(pause + Math.floor(Math.random() * pause));
      }
    }
  }

  function accepted(admission: Awaited<ReturnType<typeof admit>>) {
    switch (admission.status) {
      case "accepted": return;
      case "missing": throw new HttpError(404, "session_not_found", "The marking session was not found.");
      case "ended": throw new HttpError(410, "session_ended", "The marking session has ended.");
      case "full": throw new HttpError(429, "queue_full", "The waiting list is full. Send the sheet again later.");
      case "grading_in_progress":
        throw new HttpError(409, "grading_in_progress", "This grading number already has work in progress.");
    }
  }

  async function readJob(gradingNumber: string) {
    const flowId = gradingFlowId(gradingNumber);
    try {
      for (;;) {
        const before = await client.describeFlow(flowId);
        const [job, result] = await client.getAttributes(flowId, gradingRequest, gradingResult);
        const after = await client.describeFlow(flowId);
        if (before.runId !== after.runId || before.status !== after.status) continue;
        if (!job) throw new Error(`Missing identity for grading run ${after.runId}`);
        return { job, result, run: after };
      }
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }

  async function findPending(sessionNumber: string, gradingNumber: string) {
    for (const id of [sessionFlowId(sessionNumber), regradeFlowId(sessionNumber)]) {
      try {
        const pending = await client.invokeRPC(sessions.findPendingGrade, id, { gradingNumber });
        if (pending) return pending;
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    return null;
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const route = /^\/(sessions|gradings)\/([^/]+)(?:\/(sheets|regrade))?$/.exec(pathname);
    if (!route?.[2]) throw new HttpError(404, "route_not_found", "Unknown endpoint.");
    let number: string;
    try {
      number = decodeURIComponent(route[2]);
    } catch {
      throw new HttpError(400, "invalid_input", "Invalid identifier.");
    }
    const [, resource, , action] = route;
    const key = request.headers["idempotency-key"] ?? randomUUID();

    if (resource === "sessions") {
      const sessionNumber = identifier(number, "session_number");
      const flowId = sessionFlowId(sessionNumber);
      if (request.method === "POST" && !action) {
        const { sheets } = record(await readJson(request));
        if (!Array.isArray(sheets) || sheets.length === 0) {
          throw new HttpError(400, "invalid_input", "sheets must contain the first batch of sheets.");
        }
        if (sheets.length > MAX_GRADING + MAX_WAITING) {
          throw new HttpError(429, "queue_full", "The first batch can contain at most 2,010 sheets.");
        }
        const batch = sheets.map(sheetFromJson);
        const requestId = operationId("start", flowId, identifier(key, "Idempotency-Key"), JSON.stringify(batch));
        const jobs = batch.map((sheet, index) => firstGrade(sheet, sessionNumber, requestId, index));
        let runId: string;
        try {
          runId = await startSchedule(flowId, jobs, "marking", requestId);
        } catch (error) {
          if (error instanceof FlowAlreadyStartedError) {
            throw new HttpError(409, "session_exists", "That session number already has a marking session.");
          }
          throw error;
        }
        return respond(response, 201, {
          session_number: sessionNumber, run_id: runId, grading_numbers: jobs.map((job) => job.gradingNumber),
        });
      }

      if (request.method === "POST" && action === "sheets") {
        const sheet = sheetFromJson(await readJson(request));
        const requestId = operationId("sheet", flowId, identifier(key, "Idempotency-Key"), JSON.stringify(sheet));
        const job = firstGrade(sheet, sessionNumber, requestId, 0);
        accepted(await admit(flowId, job));
        return respond(response, 202, { ...jobIdentity(job), status: "accepted" });
      }

      if (request.method === "GET" && !action) {
        const [state] = await client.getAttributes(flowId, sessionState);
        if (!state) throw new HttpError(404, "session_not_found", "The marking session was not found.");
        return respond(response, 200, {
          session_number: sessionNumber,
          status: state.ended ? "ended" : "open",
          graded: state.graded,
          grading: state.active.length,
          waiting: state.waiting,
          failed: state.failed,
        });
      }
    }

    if (resource === "gradings") {
      const gradingNumber = number;
      const sessionNumber = sessionOfGradingNumber(gradingNumber);
      if (!sessionNumber) throw new HttpError(404, "grading_not_found", "The grading number was not found.");

      if (request.method === "GET" && !action) {
        const pending = await findPending(sessionNumber, gradingNumber);
        const current = await readJob(gradingNumber);
        if (pending && (!current || pending.job.requestId !== current.job.requestId)) {
          return respond(response, 200, {
            ...jobIdentity(pending.job), status: pending.status,
            score: current?.result?.status === "graded" ? current.result.score : current?.job.previousScore,
          });
        }
        if (!current) throw new HttpError(404, "grading_not_found", "The grading number was not found.");
        const { job, result, run } = current;
        return respond(response, 200, {
          ...jobIdentity(job), run_id: run.runId,
          status: result?.status ?? (run.status === "running" ? "grading" : "failed"),
          score: result?.status === "graded" ? result.score : job.previousScore,
          error: result?.status === "failed" ? result.error
            : run.status !== "running" && !result ? "The scoring outcome could not be confirmed." : undefined,
        });
      }

      if (request.method === "POST" && action === "regrade") {
        const current = await readJob(gradingNumber);
        if (!current) {
          const pending = await findPending(sessionNumber, gradingNumber);
          if (pending) throw new HttpError(409, "grading_in_progress", "The first grade is still pending.");
          throw new HttpError(404, "grading_not_found", "The grading number was not found.");
        }
        const requestId = operationId("regrade", gradingNumber, identifier(key, "Idempotency-Key"));
        const job: GradingRequest = { ...current.job, kind: "regrade", requestId };
        delete job.previousScore;
        if (current.job.requestId === requestId) {
          return respond(response, 202, { ...jobIdentity(job), status: "accepted" });
        }

        const admission = await admit(sessionFlowId(sessionNumber), job);
        if (admission.status === "ended" || admission.status === "missing") {
          const flowId = regradeFlowId(sessionNumber);
          try {
            await startSchedule(flowId, [job], "regrades", requestId);
          } catch (error) {
            if (!(error instanceof FlowAlreadyStartedError)) throw error;
            accepted(await admit(flowId, job));
          }
        } else {
          accepted(admission);
        }
        return respond(response, 202, { ...jobIdentity(job), status: "accepted" });
      }
    }

    throw new HttpError(404, "route_not_found", "Unknown endpoint.");
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof HttpError) {
        respond(response, error.status, { error: error.code, message: error.message });
      } else if (missing(error)) {
        respond(response, 404, { error: "not_found", message: "The requested number was not found." });
      } else {
        console.error(error);
        respond(response, 503, { error: "try_again", message: "The request could not be confirmed. Retry using the same Idempotency-Key." });
      }
    });
  });
}
