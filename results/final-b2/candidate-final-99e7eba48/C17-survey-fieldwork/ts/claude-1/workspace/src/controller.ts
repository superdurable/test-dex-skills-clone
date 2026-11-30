import { IdReusePolicy, StopType, jsonCodec, type Client } from "@superdurable/dex";
import { startFieldwork, type FieldworkFlow } from "./fieldwork-flow.js";
import {
  studyFlowId,
  validateStudyInput,
  type FieldworkOutcome,
  type StudyInput,
  type StudyReport,
} from "./model.js";
import { studyReport, studyStatus, type StudyFlow } from "./study-flow.js";

export interface FieldworkView {
  readonly fieldworkNumber: string;
  readonly status: string;
  readonly outcome?: FieldworkOutcome;
}

const studyReportCodec = jsonCodec<StudyReport>();

/** Minimal controller: starts the process, triggers every user action, and reads state. */
export class SurveyController {
  public constructor(
    private readonly client: Client,
    private readonly studyFlow: StudyFlow,
    private readonly fieldworkFlow: FieldworkFlow,
  ) {}

  // --- Studies ---

  /** Start a study. A repeated call with the same study number attaches to the existing run. */
  public async startStudy(input: StudyInput): Promise<string> {
    validateStudyInput(input);
    return this.client.startFlow(this.studyFlow, studyFlowId(input.studyNumber), input, {
      requestId: `start-study:${input.studyNumber}`,
      idReusePolicy: IdReusePolicy.DISALLOW,
      ignoreAlreadyStarted: true,
    });
  }

  /** Study status: "fieldwork-running", "stopping-remaining-fieldwork", "closed", or undefined before it initializes. */
  public async getStudyStatus(studyNumber: string): Promise<string | undefined> {
    const [status] = await this.client.getAttributes(studyFlowId(studyNumber), studyStatus);
    return status;
  }

  /** The report of a closed study, or undefined while it is open. Researchers read this. */
  public async getStudyReport(studyNumber: string): Promise<StudyReport | undefined> {
    const [report] = await this.client.getAttributes(studyFlowId(studyNumber), studyReport);
    return report;
  }

  /** Wait (bounded) until the study closes and return its report. */
  public async waitForStudyReport(studyNumber: string, timeoutMs: number): Promise<StudyReport> {
    const result = await this.client.waitForFlow(studyFlowId(studyNumber), timeoutMs);
    if (result.status !== "completed") throw new Error(`study ${studyNumber} ended ${result.status}`);
    return result.singleOutput(studyReportCodec);
  }

  // --- Fieldwork, by its own fieldwork number ---

  /** Other teams start fieldwork directly, without a study. */
  public async startFieldworkDirectly(fieldworkNumber: string, panel: string): Promise<void> {
    await startFieldwork(this.client, this.fieldworkFlow, { fieldworkNumber, panel });
  }

  public async getFieldwork(fieldworkNumber: string): Promise<FieldworkView> {
    const info = await this.client.describeFlow(fieldworkNumber);
    const [outcome] = await this.client.getAttributes(fieldworkNumber, this.fieldworkFlow.outcome);
    return { fieldworkNumber, status: info.status, ...(outcome ? { outcome } : {}) };
  }

  /** Retry a fieldwork that is no longer running. The retry is not reported to a study. */
  public async retryFieldwork(fieldworkNumber: string, panel: string, retryNumber: number): Promise<void> {
    if (retryNumber < 1) throw new RangeError("retryNumber starts at 1");
    await startFieldwork(this.client, this.fieldworkFlow, { fieldworkNumber, panel }, retryNumber);
  }

  public async stopFieldwork(fieldworkNumber: string, reason: string): Promise<void> {
    await this.client.stopFlow(fieldworkNumber, { type: StopType.CANCEL, reason });
  }
}
