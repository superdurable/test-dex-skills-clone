/**
 * A minimal controller: start a study and read its report. It also starts, looks up, and stops
 * one fieldwork by its number, as the other teams do in their own system.
 */

import {
  Client,
  FlowAlreadyStartedError,
  IdReusePolicy,
  Registry,
  StopType,
  openBlobCache,
} from "@superdurable/dex";

import { fieldworkStatusOf, startFieldworkRun } from "./fieldwork-client.js";
import { FieldworkFlow, fieldworkResponseCount } from "./fieldwork-flow.js";
import { FakePanelService } from "./panel-service.js";
import {
  FIELDWORK_FLOW_TYPE,
  MAX_PANELS,
  MIN_PANELS,
  fieldworkNumberOf,
  fieldworkStartRequestId,
  requestIdOf,
  type FieldworkRequest,
  type StudyReport,
  type SurveyStudy,
} from "./survey-models.js";
import { SurveyStudyFlow, studyReport } from "./survey-study-flow.js";

/** The study number already belongs to a different study request. */
export class StudyConflictError extends Error {}

/** The fieldwork number already belongs to a different fieldwork request. */
export class FieldworkConflictError extends Error {}

/** What the fieldwork team sees when it looks up one fieldwork by its number. */
export interface FieldworkView {
  readonly fieldworkNumber: string;
  readonly status: string;
  readonly responseCount?: number;
}

export function studyFlowId(studyNumber: string): string {
  return `study-${studyNumber}`;
}

export class SurveyStudyController {
  public constructor(
    private readonly client: Client,
    private readonly studyFlow: SurveyStudyFlow,
    private readonly fieldworkFlow: FieldworkFlow,
  ) {}

  /** Starts one run per study number; a retry of the same request starts nothing new. */
  public async startStudy(study: SurveyStudy): Promise<string> {
    if (study.panelIds.length < MIN_PANELS || study.panelIds.length > MAX_PANELS) {
      throw new RangeError(`a study needs ${MIN_PANELS} to ${MAX_PANELS} panels`);
    }
    const flowId = studyFlowId(study.studyNumber);
    try {
      await this.client.startFlow(this.studyFlow, flowId, study, {
        idReusePolicy: IdReusePolicy.DISALLOW,
        requestId: requestIdOf("start-study", study.studyNumber, study.questionnaire, study.kind, study.panelIds),
        ignoreAlreadyStarted: true,
      });
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) {
        throw new StudyConflictError(flowId);
      }
      throw error;
    }
    return flowId;
  }

  /** Reads the report as it stands now; it is final once closed is true. */
  public async readReport(studyNumber: string): Promise<StudyReport | undefined> {
    const [report] = await this.client.getAttributes(studyFlowId(studyNumber), studyReport);
    return report;
  }

  /** Waits until the study closes, then reads its final report. */
  public async readFinalReport(studyNumber: string): Promise<StudyReport | undefined> {
    await this.client.waitForFlow(studyFlowId(studyNumber));
    return this.readReport(studyNumber);
  }

  /** Another team starts fieldwork under its own number, with the same 30-day limit; it reports to nobody. */
  public async startFieldworkDirectly(fieldworkNumber: string, questionnaire: string, panelId: string): Promise<void> {
    const request: FieldworkRequest = { fieldworkNumber, questionnaire, panelId };
    try {
      await startFieldworkRun(
        this.client,
        this.fieldworkFlow,
        request,
        fieldworkStartRequestId(request),
        IdReusePolicy.DISALLOW,
      );
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) {
        throw new FieldworkConflictError(fieldworkNumber);
      }
      throw error;
    }
  }

  /** Shows the latest run of one fieldwork number, as the fieldwork team sees it. */
  public async lookUpFieldwork(fieldworkNumber: string): Promise<FieldworkView> {
    const info = await this.client.describeFlow(fieldworkNumber);
    if (info.flowType !== FIELDWORK_FLOW_TYPE) {
      throw new Error(`${fieldworkNumber} is not a fieldwork number`);
    }
    const status = fieldworkStatusOf(info.status);
    if (info.status !== "completed") {
      return { fieldworkNumber, status };
    }
    const [count] = await this.client.getAttributes(fieldworkNumber, fieldworkResponseCount);
    return { fieldworkNumber, status, responseCount: count === undefined ? undefined : Number(count) };
  }

  /**
   * Stops the latest run of one fieldwork number, as the fieldwork team does. A study that
   * claimed that run records it as canceled at its next reconcile read.
   */
  public async stopFieldwork(fieldworkNumber: string): Promise<void> {
    await this.client.stopFlow(fieldworkNumber, { type: StopType.CANCEL, reason: "stopped by the fieldwork team" });
  }
}

export function newSurveyStudyController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): SurveyStudyController {
  // Both Flows reach the Client lazily; it exists before any Step runs.
  const getClient = (): Client => client;
  const fieldworkFlow = new FieldworkFlow(new FakePanelService(), getClient, (): SurveyStudyFlow => studyFlow);
  const studyFlow = new SurveyStudyFlow(getClient, fieldworkFlow);
  const cache = openBlobCache({ directory: ".dex-blob-cache/survey-study", maxBytes: 1 << 28 });
  const client: Client = new Client(new Registry([fieldworkFlow, studyFlow]), cache, { serverAddress });
  return new SurveyStudyController(client, studyFlow, fieldworkFlow);
}

export async function runDemo(): Promise<void> {
  const controller = newSurveyStudyController();
  const panelIds = ["north", "south", "east", "west", "central-closed"];
  await controller.startStudy({ studyNumber: "S-1001", questionnaire: "Q-commute", kind: "full", panelIds });
  await controller.startStudy({ studyNumber: "S-1002", questionnaire: "Q-commute", kind: "quick", panelIds });
  console.log("fieldwork lookup", await controller.lookUpFieldwork(fieldworkNumberOf("S-1001", "north")));
  console.log("full study report", await controller.readFinalReport("S-1001"));
  console.log("quick study report", await controller.readFinalReport("S-1002"));
}
