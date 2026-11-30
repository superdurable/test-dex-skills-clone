import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, RpcLockConflictError, type Client,
} from "@superdurable/dex";
import { attemptOutcomes, jobState } from "./grading-job.js";
import {
  admissions, finalProgress, initialSessionState, progress, startRegradeDispatcher,
  type Admission, type MarkingSessionFlow,
} from "./marking-session.js";
import { dispatcherId, fingerprint, gradeFlowId, GRADING_SLOTS, initialWork, key, WAITING_CAPACITY } from "./model.js";
import type { Sheet, Work } from "./model.js";

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfter?: number) {
    super(message);
  }
}

function identifier(value: unknown, field: string): string {
  if (
    typeof value !== "string" || value.trim().length === 0 ||
    Buffer.byteLength(value) > 128 || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new HttpError(400, "invalid_input", `${field} must be a nonempty string of at most 128 bytes`);
  }
  return value;
}

function sheet(value: unknown): Sheet {
  if (typeof value !== "object" || value === null || !("sheetId" in value) || !("candidateNumber" in value)) {
    throw new HttpError(400, "invalid_input", "A sheet requires sheetId and candidateNumber");
  }
  return { sheetId: identifier(value.sheetId, "sheetId"), candidateNumber: identifier(value.candidateNumber, "candidateNumber") };
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) {
      request.resume();
      throw new HttpError(413, "body_too_large", "Request exceeds 2 MiB");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json", "Expected a JSON request body");
  }
}

async function retryLock<T>(action: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 15_000;
  let backoff = 5;
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError)) throw error;
      if (Date.now() >= deadline) {
        throw new HttpError(503, "session_busy", "Session is busy. Send the same request again.", 1);
      }
      await delay(backoff + Math.random() * backoff);
      backoff = Math.min(backoff * 2, 125);
    }
  }
}

function admissionReply(result: Admission, work: Work) {
  switch (result.status) {
    case "accepted":
      return { status: "accepted", gradingNumber: work.gradingNumber, attemptId: work.attemptId };
    case "full":
      throw new HttpError(429, "session_full", "The waiting list is full. Send the sheet again later.", 5);
    case "closed":
      throw new HttpError(410, "session_ended", "This marking session has ended");
    case "conflict":
      throw new HttpError(409, "admission_conflict", "This sheet or request already has different data");
  }
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function segment(value: string, field: string) {
  try {
    return identifier(decodeURIComponent(value), field);
  } catch (error) {
    if (error instanceof URIError) throw new HttpError(400, "invalid_path", "Invalid URL encoding");
    throw error;
  }
}

export function createController(client: Client, sessionFlow: MarkingSessionFlow) {
  async function readArchive(sessionNumber: string) {
    try {
      const [snapshot] = await client.getAttributes(dispatcherId(sessionNumber, "regrades"), finalProgress);
      return snapshot;
    } catch (error) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  async function readSession(sessionNumber: string) {
    const id = dispatcherId(sessionNumber);
    try {
      const [snapshot] = await client.getAttributes(id, progress);
      if (!snapshot) throw new HttpError(503, "session_unavailable", "Session state is unavailable", 5);
      return snapshot;
    } catch (error) {
      if (!(error instanceof FlowNotFoundError)) throw error;
      const archived = await readArchive(sessionNumber);
      if (!archived) throw error;
      return archived;
    }
  }

  async function startSession(sessionNumber: string, body: unknown) {
    if (typeof body !== "object" || body === null || !("sheets" in body) || !Array.isArray(body.sheets) || !body.sheets.length) {
      throw new HttpError(400, "invalid_input", "Supply a nonempty sheets array");
    }
    if (body.sheets.length > GRADING_SLOTS + WAITING_CAPACITY) {
      throw new HttpError(413, "batch_too_large", "The first batch can contain up to 2,010 sheets");
    }
    const batch = body.sheets.map(value => initialWork(sessionNumber, sheet(value)));
    if (new Set(batch.map(work => work.sheetId)).size !== batch.length) {
      throw new HttpError(400, "duplicate_sheet", "Each sheetId must be unique within the first batch");
    }

    if (await readArchive(sessionNumber)) {
      throw new HttpError(410, "session_ended", "This marking session has ended");
    }
    const { active, attributes } = initialSessionState("marking", batch);
    const flowId = dispatcherId(sessionNumber);
    try {
      const runId = await client.startFlow(sessionFlow, flowId, active, {
        attributes,
        requestId: key("first-batch", ...batch.map(fingerprint)),
        ignoreAlreadyStarted: true,
      });
      return { sessionNumber, flowId, runId, sheets: batch.map(({ sheetId, gradingNumber }) => ({ sheetId, gradingNumber })) };
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) {
        throw new HttpError(409, "session_exists", "This session number already has a different first batch");
      }
      throw error;
    }
  }

  async function admit(id: string, work: Work): Promise<Admission> {
    try {
      return await retryLock(() => client.invokeRPCWithOptions(sessionFlow.admitSheet, id, work, {
        loadAttributeMapInstances: [admissions.load(work.attemptId)],
      }));
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        const snapshot = id === dispatcherId(work.sessionNumber)
          ? await readSession(work.sessionNumber)
          : (await client.getAttributes(id, progress))[0];
        if (snapshot?.status === "ended") return { status: "closed" };
        throw new HttpError(503, "session_unavailable", "The dispatcher is unavailable. Try again later.", 5);
      }
      throw error;
    }
  }

  async function readJob(gradingNumber: string) {
    const id = gradeFlowId(gradingNumber);
    const [job] = await client.getAttributes(id, jobState);
    if (!job) throw new HttpError(404, "not_found", "Grading job not found");
    return job;
  }

  async function regrade(gradingNumber: string, requestKey: string) {
    const job = await readJob(gradingNumber);
    const work: Work = {
      ...job.assignment.work,
      kind: "regrade",
      attemptId: key("regrade", gradingNumber, requestKey),
    };
    const original = dispatcherId(work.sessionNumber);
    const result = await admit(original, work);
    if (result.status !== "closed") return admissionReply(result, work);

    // The original dispatcher may have accepted this request before its reply was lost.
    try {
      const [admitted] = await client.getAttributes(original, admissions.instance(work.attemptId));
      if (admitted) return admissionReply({ status: "accepted" }, work);
    } catch (error) {
      if (!(error instanceof FlowNotFoundError)) throw error;
      const [outcome] = await client.getAttributes(gradeFlowId(gradingNumber), attemptOutcomes.instance(work.attemptId));
      if (outcome) return admissionReply({ status: "accepted" }, work);
    }

    const archived = await readArchive(work.sessionNumber);
    const regrades = archived
      ? dispatcherId(work.sessionNumber, "regrades")
      : await startRegradeDispatcher(client, sessionFlow, {
        sessionNumber: work.sessionNumber,
        snapshot: await readSession(work.sessionNumber),
      });
    return admissionReply(await admit(regrades, work), work);
  }

  return createServer(async (request, response) => {
    try {
      const path = new URL(request.url ?? "/", "http://localhost").pathname.split("/");
      const method = request.method;
      if (path[1] === "sessions" && path[2]) {
        const sessionNumber = segment(path[2], "sessionNumber");
        if (path.length === 3 && method === "POST") {
          return json(response, 202, await startSession(sessionNumber, await readJson(request)));
        }
        if (path.length === 3 && method === "GET") {
          const snapshot = await readSession(sessionNumber);
          return json(response, 200, { sessionNumber, ...snapshot });
        }
        if (path.length === 4 && path[3] === "regrades" && method === "GET") {
          const [snapshot] = await client.getAttributes(dispatcherId(sessionNumber, "regrades"), progress);
          return json(response, 200, { sessionNumber, ...snapshot });
        }
        if (path.length === 4 && path[3] === "sheets" && method === "POST") {
          const work = initialWork(sessionNumber, sheet(await readJson(request)));
          return json(response, 202, admissionReply(await admit(dispatcherId(sessionNumber), work), work));
        }
      }

      if (path[1] === "gradings" && path[2]) {
        const gradingNumber = segment(path[2], "gradingNumber");
        if (path.length === 3 && method === "GET") {
          const job = await readJob(gradingNumber);
          const { attemptId, sessionNumber, sheetId, candidateNumber } = job.assignment.work;
          const flow = await client.describeFlow(gradeFlowId(gradingNumber));
          return json(response, 200, {
            gradingNumber, sessionNumber, sheetId, candidateNumber, attemptId, attempts: job.attempts,
            score: job.outcome?.status === "graded" ? job.outcome.score : undefined,
            error: job.outcome?.status === "failed" ? job.outcome.error : undefined,
            status: job.outcome?.status ?? (flow.status === "running" ? "being_graded" : "failed"),
            lastScore: job.lastScore,
          });
        }
        if (path.length === 4 && path[3] === "regrade" && method === "POST") {
          const requestKey = identifier(request.headers["idempotency-key"] ?? randomUUID(), "Idempotency-Key");
          return json(response, 202, { ...await regrade(gradingNumber, requestKey), requestKey });
        }
      }
      throw new HttpError(404, "not_found", "Route not found");
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.retryAfter) response.setHeader("Retry-After", error.retryAfter);
        return json(response, error.status, { code: error.code, error: error.message });
      }
      if (error instanceof FlowNotFoundError) {
        return json(response, 404, { code: "not_found", error: "Session or grading job not found" });
      }
      console.error(error);
      if (error instanceof DexServiceError) {
        response.setHeader("Retry-After", 5);
        return json(response, 503, { code: "dex_unavailable", error: "Dex could not confirm the request. Retry with the same inputs." });
      }
      return json(response, 500, { code: "internal_error", error: "Unexpected application error" });
    }
  });
}
