import { createHash } from "node:crypto";
import {
  Attribute, Channel, ChannelMap, FlowAlreadyStartedError, FlowClosingError,
  FlowNotActiveOrNotFoundError, FlowNotFoundError, InitialAttribute, StepList, StepMovement,
  Timer, Wait, deadEnd, forceComplete, goTo, goToMany, jsonCodec, voidCodec,
  type Client, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision,
} from "@superdurable/dex";
import {
  Fieldwork, ended, fieldworkFlowId, startFieldwork, type FieldworkOutcome,
} from "./fieldwork.js";

export interface StudyInput {
  studyNumber: string;
  questionnaire: string;
  kind: "full" | "quick";
  panels: string[];
}

interface PanelResult {
  panelId: string;
  fieldworkNumber: string;
  outcome: FieldworkOutcome;
}

type ReportRow = {
  panelId: string;
  fieldworkNumber: string;
} & (
  | { status: "completed"; responseCount: number }
  | { status: "failed"; reason: string }
);

type StudyReport = { studyNumber: string } & (
  | { kind: "full"; panels: ReportRow[] }
  | { kind: "quick"; endedPanels: ReportRow[]; stoppedFieldworkNumbers: string[] }
);

interface StudyProgress {
  status: "running" | "stopping" | "closed";
  outcomes: PanelResult[];
  report?: StudyReport;
}

const plan = new Attribute("study", jsonCodec<StudyInput>());
const progress = new Attribute("progress", jsonCodec<StudyProgress>());
const results = new Channel("panel-results", jsonCodec<PanelResult>());
const stops = new ChannelMap("stop-panel", jsonCodec<{ stop: true }>());

const studyFlowId = (number: string): string => `study-${createHash("sha256").update(number).digest("hex")}`;
const numberPart = (value: string): string =>
  /^[A-Za-z0-9-]+$/.test(value) ? value : `_${Buffer.from(value).toString("base64url")}`;
const panelNumber = (study: string, panel: string): string =>
  `FW-${numberPart(study)}:${numberPart(panel)}`;

function studyPlan(context: Context): StudyInput {
  const value = plan.get(context);
  if (!value) throw new Error("Study input is missing");
  return value;
}

function studyProgress(context: Context): StudyProgress {
  return progress.get(context) ?? { status: "running", outcomes: [] };
}

export function startStudy(client: Client, flow: Study, input: StudyInput, requestId: string) {
  return client.startFlow(flow, studyFlowId(input.studyNumber), undefined, {
    requestId,
    ignoreAlreadyStarted: true,
    attributes: [InitialAttribute.of(plan, input)],
  });
}

export async function readStudy(client: Client, number: string) {
  const [input, state] = await client.getAttributes(studyFlowId(number), plan, progress);
  if (!input) throw new Error("Study input is missing");
  return {
    ...input,
    fieldwork: input.panels.map(panelId => ({
      panelId,
      fieldworkNumber: panelNumber(number, panelId),
    })),
    ...(state ?? { status: "running", outcomes: [] }),
  };
}

interface TrackInput {
  panelId: string;
  fieldworkNumber: string;
  runId: string;
  stopSent?: boolean;
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Schedule the start of one fieldwork job per panel."
class DispatchPanels implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return "DispatchPanels"; }

  execute(context: Context, _input: void): StepDecision {
    const study = studyPlan(context);
    return goToMany(
      StepMovement.of(CollectResults, undefined),
      ...study.panels.map(panelId => StepMovement.of(StartFieldwork, { panelId })),
    );
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Start a numbered fieldwork job or claim its matching existing run."
class StartFieldwork implements Step<{ panelId: string }> {
  constructor(private readonly client: () => Client, private readonly fieldwork: Fieldwork) {}
  getStepType() { return "StartFieldwork"; }

  async execute(context: Context, { panelId }: { panelId: string }): Promise<StepDecision> {
    const study = studyPlan(context);
    const fieldworkNumber = panelNumber(study.studyNumber, panelId);
    const flowId = fieldworkFlowId(fieldworkNumber);
    const getClient = this.client;
    const client = getClient();
    let runId: string;
    try {
      runId = await startFieldwork(
        client, this.fieldwork, { fieldworkNumber, panelId, questionnaire: study.questionnaire },
        `study:${context.runId}:${fieldworkNumber}`,
      );
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      const existing = await client.invokeRPC(this.fieldwork.getState, flowId);
      if (existing.job.fieldworkNumber !== fieldworkNumber || existing.job.panelId !== panelId ||
          existing.job.questionnaire !== study.questionnaire) {
        results.publish(context, {
          panelId, fieldworkNumber, outcome: { status: "failed", reason: "identity_conflict" },
        });
        return deadEnd();
      }
      // Direct retries preserve the run originally associated with this fieldwork number.
      runId = existing.firstRunId;
    }
    return goTo(TrackFieldwork, { panelId, fieldworkNumber, runId });
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Observe the claimed run and relay a quick-study stop to that run."
class TrackFieldwork implements Step<TrackInput> {
  constructor(
    private readonly client: () => Client,
    private readonly fieldwork: Fieldwork,
    private readonly pollIntervalMs: number,
  ) {}
  getStepType() { return "TrackFieldwork"; }

  waitFor(_context: Context, input: TrackInput): Wait {
    return Wait.anyOf(
      stops.forOne(input.panelId),
      Timer.byDuration(input.stopSent ? Math.min(this.pollIntervalMs, 1_000) : this.pollIntervalMs, "fieldwork-state"),
    );
  }

  async execute(context: Context, input: TrackInput): Promise<StepDecision> {
    const { panelId, fieldworkNumber, runId } = input;
    const getClient = this.client;
    const client = getClient();
    const flowId = fieldworkFlowId(fieldworkNumber);
    if (stops.results(context, panelId).length && !input.stopSent) {
      try {
        await client.invokeRPCWithOptions(
          this.fieldwork.requestStop, flowId, { reason: "quick_study" },
          { requestId: `quick-study:${context.runId}` }, runId,
        );
      } catch (error) {
        if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) throw error;
      }
      input = { ...input, stopSent: true };
    }
    try {
      const state = await client.invokeRPC(this.fieldwork.getState, flowId, runId);
      if (ended(state.status)) {
        results.publish(context, { panelId, fieldworkNumber, outcome: state.status });
        return deadEnd();
      }
    } catch (error) {
      if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError)) throw error;
      results.publish(context, {
        panelId, fieldworkNumber, outcome: { status: "failed", reason: "run_unavailable" },
      });
      return deadEnd();
    }
    return goTo(TrackFieldwork, input);
  }
}

function makeReport(study: StudyInput, outcomes: Map<string, PanelResult>): StudyReport {
  const panels: ReportRow[] = [];
  const stoppedFieldworkNumbers: string[] = [];
  for (const panelId of study.panels) {
    const result = outcomes.get(panelId);
    if (!result) throw new Error(`Missing result for panel ${panelId}`);
    const { fieldworkNumber, outcome } = result;
    if (outcome.status === "stopped" && study.kind === "quick") {
      stoppedFieldworkNumbers.push(fieldworkNumber);
    } else if (outcome.status === "completed") {
      panels.push({ panelId, fieldworkNumber, status: "completed", responseCount: outcome.responseCount });
    } else {
      panels.push({ panelId, fieldworkNumber, status: "failed", reason: outcome.reason });
    }
  }
  return study.kind === "quick"
    ? { studyNumber: study.studyNumber, kind: "quick", endedPanels: panels, stoppedFieldworkNumbers }
    : { studyNumber: study.studyNumber, kind: "full", panels };
}

// dex:group group-id:close group-label:"Close study"
// dex:explanation text:"Count outcomes, request quick-study stops at quorum, and publish the report."
class CollectResults implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return "CollectResults"; }

  waitFor(): Wait {
    return Wait.until(results.atLeast(1));
  }

  execute(context: Context, _input: void): StepDecision {
    const study = studyPlan(context);
    const current = studyProgress(context);
    const outcomes = new Map(current.outcomes.map(item => [item.panelId, item]));
    for (const result of results.results(context)) outcomes.set(result.panelId, result);
    const state: StudyProgress = { status: current.status, outcomes: [...outcomes.values()] };
    if (outcomes.size === study.panels.length) {
      const report = makeReport(study, outcomes);
      progress.set(context, { ...state, status: "closed", report });
      return forceComplete(report);
    }
    if (study.kind === "quick" && state.status === "running" &&
        outcomes.size >= Math.ceil(study.panels.length / 2)) {
      for (const panelId of study.panels) {
        if (!outcomes.has(panelId)) stops.publish(context, panelId, { stop: true });
      }
      state.status = "stopping";
    }
    progress.set(context, state);
    return goTo(CollectResults, undefined);
  }
}

export class Study implements Flow<void> {
  private readonly dispatch = new DispatchPanels();
  private readonly collect = new CollectResults();
  private readonly start: StartFieldwork;
  private readonly track: TrackFieldwork;

  constructor(client: () => Client, fieldwork: Fieldwork, pollIntervalMs: number) {
    this.start = new StartFieldwork(client, fieldwork);
    this.track = new TrackFieldwork(client, fieldwork, pollIntervalMs);
  }

  getFlowType() { return "Study"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.dispatch).otherSteps(this.start, this.track, this.collect);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [plan, progress], channels: [results, stops] };
  }
}
