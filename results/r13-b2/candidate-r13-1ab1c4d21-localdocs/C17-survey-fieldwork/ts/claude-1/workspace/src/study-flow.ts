import {
  Attribute, Channel, ExecuteFailure, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError,
  LongPollTimeoutError, StepList, StepMovement, Wait, deadEnd, declareRPCMethod, goTo, goToMany, forceFail,
  jsonCodec, stringCodec, withCancelingSteps,
  type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";
import { FieldworkFlow, fieldworkResultCodec, startFieldwork, type FieldworkResult } from "./fieldwork-flow.js";
import { panel } from "./panel.js";

export interface StudyInput {
  readonly studyNumber: string;
  readonly questionnaire: string;
  readonly kind: "full" | "quick";
  readonly panels: readonly string[];
}
interface PanelJob {
  readonly studyNumber: string;
  readonly panelId: string;
  readonly fieldworkNumber: string;
  readonly questionnaire: string;
}
export interface PanelEnd {
  readonly panelId: string;
  readonly fieldworkNumber: string;
  readonly result: FieldworkResult;
}
/** Report of a closed study. Full: every panel in `panels`. Quick: `panels` are the ended ones, plus `stopped`. */
export interface StudyReport {
  readonly studyNumber: string;
  readonly kind: "full" | "quick";
  readonly panels: readonly {
    readonly panelId: string;
    readonly fieldworkNumber: string;
    readonly outcome: "completed" | "failed" | "stopped";
    readonly responseCount?: number;
  }[];
  readonly stoppedFieldworkNumbers?: readonly string[];
}
export interface StudyState {
  readonly status: "running" | "closed";
  readonly report: StudyReport | null;
}

export const fieldworkNumberFor = (studyNumber: string, panelId: string) => `FW-${studyNumber}-${panelId}`;

const inputCodec = jsonCodec<StudyInput>({
  typeName: "StudyInput",
  decode: (v) => {
    const c = v as Partial<StudyInput>;
    if (typeof c.studyNumber !== "string" || typeof c.questionnaire !== "string" ||
      (c.kind !== "full" && c.kind !== "quick") || !Array.isArray(c.panels)) throw new TypeError("invalid StudyInput");
    return { studyNumber: c.studyNumber, questionnaire: c.questionnaire, kind: c.kind, panels: c.panels as string[] };
  },
});
const jobCodec = jsonCodec<PanelJob>({ typeName: "PanelJob" });
const endCodec = jsonCodec<PanelEnd>({ typeName: "PanelEnd" });
const statusAttribute = new Attribute("study-status", stringCodec);
const reportAttribute = new Attribute("study-report", jsonCodec<StudyReport>({ typeName: "StudyReport" }));
const panelEnded = new Channel("panel-ended", endCodec);

type ClientProvider = () => Client;

const failureOptions = () => ({ executeFailure: ExecuteFailure.proceedTo(ReportPanelFailure) });

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Validates the study and starts fieldwork on every panel in parallel, next to the closing Step."
class BeginStudy implements Step<StudyInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "BeginStudy"; }
  public execute(context: Context, input: StudyInput): StepDecision {
    const unique = new Set(input.panels);
    if (input.panels.length < 2 || input.panels.length > 500 || unique.size !== input.panels.length) {
      return forceFail("a study needs 2 to 500 distinct panels");
    }
    statusAttribute.set(context, "running");
    return goToMany(
      StepMovement.of(CloseStudy, input),
      ...input.panels.map((panelId) => StepMovement.of(StartFieldwork, {
        studyNumber: input.studyNumber, panelId, questionnaire: input.questionnaire,
        fieldworkNumber: fieldworkNumberFor(input.studyNumber, panelId),
      } satisfies PanelJob)),
    );
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Starts the panel's fieldwork as its own top-level Flow, keyed by its fieldwork number."
class StartFieldwork implements Step<PanelJob> {
  public readonly inputCodec = jobCodec;
  public constructor(private readonly client: ClientProvider, private readonly fieldwork: () => FieldworkFlow) {}
  public getStepType(): string { return "StartFieldwork"; }
  public getStepOptions() { return failureOptions(); }
  public async execute(_context: Context, job: PanelJob): Promise<StepDecision> {
    await startFieldwork(this.client(), this.fieldwork(), {
      fieldworkNumber: job.fieldworkNumber, panelId: job.panelId, questionnaire: job.questionnaire,
    }, `study:${job.studyNumber}:${job.fieldworkNumber}`);
    return goTo(WatchFieldwork, job);
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Watches the fieldwork Flow and reports its end to the study."
class WatchFieldwork implements Step<PanelJob> {
  public readonly inputCodec = jobCodec;
  public constructor(private readonly client: ClientProvider) {}
  public getStepType(): string { return "WatchFieldwork"; }
  public getStepOptions() { return { ...failureOptions(), heartbeatTimeoutMs: 120_000 }; }
  public async execute(context: Context, job: PanelJob): Promise<StepDecision> {
    let flowResult;
    try {
      flowResult = await this.client().waitForFlow(job.fieldworkNumber, 25_000);
    } catch (error) {
      if (error instanceof LongPollTimeoutError) return goTo(WatchFieldwork, job); // still running
      throw error;
    }
    let result: FieldworkResult = { status: "failed" };
    if (flowResult.status === "completed") result = flowResult.singleOutput(fieldworkResultCodec);
    panelEnded.publish(context, { panelId: job.panelId, fieldworkNumber: job.fieldworkNumber, result });
    return deadEnd();
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Counts a fieldwork that could not be started or watched as failed."
class ReportPanelFailure implements Step<PanelJob> {
  public readonly inputCodec = jobCodec;
  public getStepType(): string { return "ReportPanelFailure"; }
  public execute(context: Context, job: PanelJob): StepDecision {
    panelEnded.publish(context, { panelId: job.panelId, fieldworkNumber: job.fieldworkNumber, result: { status: "failed" } });
    return deadEnd();
  }
}

// dex:group group-id:close group-label:"Close"
// dex:explanation text:"Waits for all panels (full) or half of them (quick); a quick study stops the rest and reports."
class CloseStudy implements Step<StudyInput> {
  public readonly inputCodec = inputCodec;
  public constructor(private readonly client: ClientProvider, private readonly fieldwork: () => FieldworkFlow) {}
  public getStepType(): string { return "CloseStudy"; }
  public waitFor(_context: Context, input: StudyInput): Wait {
    const needed = input.kind === "full" ? input.panels.length : Math.ceil(input.panels.length / 2);
    return Wait.until(panelEnded.atLeast(needed));
  }
  public async execute(context: AsyncContext, input: StudyInput): Promise<StepDecision> {
    const ended = new Map<string, PanelEnd>();
    for (const end of panelEnded.results(context)) ended.set(end.panelId, end);
    const stopped: string[] = [];
    if (input.kind === "quick") {
      const pending = input.panels.filter((p) => !ended.has(p));
      await Promise.all(pending.map(async (panelId) => {
        const fieldworkNumber = fieldworkNumberFor(input.studyNumber, panelId);
        const answer = await this.stop(fieldworkNumber, context);
        if (answer.status === "completed" || answer.status === "failed") {
          // It ended on its own just before the stop reached it.
          ended.set(panelId, { panelId, fieldworkNumber, result: answer.status === "completed"
            ? { status: "completed", responseCount: answer.response_count ?? 0 } : { status: "failed" } });
        } else {
          stopped.push(fieldworkNumber);
        }
      }));
    }
    const report: StudyReport = {
      studyNumber: input.studyNumber,
      kind: input.kind,
      panels: input.panels.filter((p) => ended.has(p)).map((p) => {
        const end = ended.get(p)!;
        return { panelId: p, fieldworkNumber: end.fieldworkNumber, outcome: end.result.status,
          ...(end.result.responseCount !== undefined ? { responseCount: end.result.responseCount } : {}) };
      }),
      ...(input.kind === "quick" ? { stoppedFieldworkNumbers: stopped.sort() } : {}),
    };
    reportAttribute.set(context, report);
    statusAttribute.set(context, "closed");
    // The Flow stays open (no further Steps) so researchers can read the report beyond Dex's closed-run retention.
    return withCancelingSteps(deadEnd(), StartFieldwork, WatchFieldwork);
  }
  /** Stops through the fieldwork Flow when it exists, then at the panel directly (idempotent, covers a stop before start). */
  private async stop(fieldworkNumber: string, context: AsyncContext) {
    try {
      await this.client().invokeRPC(this.fieldwork().requestStop, fieldworkNumber);
    } catch (error) {
      if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError || error instanceof FlowClosingError)) throw error;
    }
    return panel.stop(fieldworkNumber, context.cancellationSignal);
  }
}

export class StudyFlow implements Flow<StudyInput> {
  private readonly begin = new BeginStudy();
  private readonly startFieldworkStep: StartFieldwork;
  private readonly watch: WatchFieldwork;
  private readonly fail = new ReportPanelFailure();
  private readonly close: CloseStudy;

  public constructor(client: ClientProvider, fieldwork: () => FieldworkFlow) {
    this.startFieldworkStep = new StartFieldwork(client, fieldwork);
    this.watch = new WatchFieldwork(client);
    this.close = new CloseStudy(client, fieldwork);
  }
  public getFlowType(): string { return "StudyFlow"; }
  public getSteps(): StepList<StudyInput> {
    return StepList.startStep(this.begin).otherSteps(this.startFieldworkStep, this.watch, this.fail, this.close);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [statusAttribute, reportAttribute], channels: [panelEnded] };
  }
  public readStudy(context: Context): RPCResult<StudyState> {
    return { output: { status: (statusAttribute.get(context) as "running" | "closed" | undefined) ?? "running",
      report: reportAttribute.get(context) ?? null } };
  }
}
declareRPCMethod(StudyFlow, "readStudy", { outputCodec: jsonCodec<StudyState>({ typeName: "StudyState" }) });
export const studyAttributes = { statusAttribute, reportAttribute };
