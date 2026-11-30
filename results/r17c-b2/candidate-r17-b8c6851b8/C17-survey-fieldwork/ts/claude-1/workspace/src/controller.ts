import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, type Client } from "@superdurable/dex";
import { admitFieldwork, readFieldwork } from "./fieldwork-client.js";
import type { FieldworkFlow, FieldworkRequest } from "./fieldwork.js";
import { studyReport, studyState, validateStudy, type StudyFlow, type StudyRequest } from "./study.js";

/** Minimal controller: starts the processes, triggers each user action, reads state. */
export class Controller {
  public constructor(
    private readonly client: Client,
    private readonly studyFlow: StudyFlow,
    private readonly fieldworkFlow: FieldworkFlow,
  ) {}

  /** Starts a study. A repeat of the identical request returns the same run. */
  public async startStudy(request: StudyRequest): Promise<{ studyNumber: string; runId: string }> {
    validateStudy(request);
    const requestId = "study-start:" + createHash("sha256").update(JSON.stringify(request)).digest("hex");
    try {
      const runId = await this.client.startFlow(this.studyFlow, request.studyNumber, request, {
        requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return { studyNumber: request.studyNumber, runId };
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) throw new ControllerError(409, `study ${request.studyNumber} already exists`);
      throw error;
    }
  }

  /** Study progress: per-panel state and, once closed, the report. */
  public async getStudy(studyNumber: string) {
    try {
      const info = await this.client.describeFlow(studyNumber);
      const [state, report] = await this.client.getAttributes(studyNumber, studyState, studyReport);
      return { studyNumber, status: info.status, state, report };
    } catch (error) {
      if (error instanceof FlowNotFoundError) throw new ControllerError(404, `study ${studyNumber} not found`);
      throw error;
    }
  }

  /** The report of a study; 409 while the study is still open. */
  public async getReport(studyNumber: string) {
    const study = await this.getStudy(studyNumber);
    if (!study.report) throw new ControllerError(409, `study ${studyNumber} has not closed yet`);
    return study.report;
  }

  /** Starts fieldwork directly (other teams, or a retry once the earlier run ended). */
  public async startFieldwork(request: FieldworkRequest, requestId?: string) {
    if (!request.fieldworkNumber || !request.panelId || !request.questionnaire) {
      throw new ControllerError(400, "fieldworkNumber, panelId and questionnaire are required");
    }
    const id = requestId ?? "direct:" + randomUUID();
    const admission = await admitFieldwork(this.client, this.fieldworkFlow, request, id);
    if (!admission.admitted) throw new ControllerError(409, admission.reason);
    return { fieldworkNumber: request.fieldworkNumber, runId: admission.runId };
  }

  /** Looks fieldwork up by its number. */
  public async getFieldwork(fieldworkNumber: string) {
    try {
      return await readFieldwork(this.client, fieldworkNumber);
    } catch (error) {
      if (error instanceof FlowNotFoundError) throw new ControllerError(404, `fieldwork ${fieldworkNumber} not found`);
      throw error;
    }
  }

  /** Stops running fieldwork. Stopping ended fieldwork changes nothing. */
  public async stopFieldwork(fieldworkNumber: string, reason = "stopped by fieldwork team", requestId?: string) {
    const current = await this.getFieldwork(fieldworkNumber);
    if (current.status === "ended") return current;
    await this.client.invokeRPCWithOptions(
      this.fieldworkFlow.requestStop, fieldworkNumber, reason,
      { requestId: requestId ?? "stop:" + randomUUID() }, current.runId,
    );
    return { ...current, stopRequested: true };
  }

  /** Retries fieldwork with its recorded details; only possible once the earlier run ended. */
  public async retryFieldwork(fieldworkNumber: string, requestId?: string) {
    const current = await this.getFieldwork(fieldworkNumber);
    if (current.status === "running") throw new ControllerError(409, "fieldwork is still running");
    if (!current.details) throw new ControllerError(409, "fieldwork details unavailable");
    return this.startFieldwork(current.details, requestId ?? "retry:" + randomUUID());
  }
}

export class ControllerError extends Error {
  public constructor(public readonly status: number, message: string) {
    super(message);
  }
}
