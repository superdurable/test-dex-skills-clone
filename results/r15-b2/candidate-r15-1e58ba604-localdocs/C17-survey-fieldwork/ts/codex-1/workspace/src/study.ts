import {
  Attribute, Channel, DexServiceError, ExecuteFailure, StepList, StepMovement, Timer, Wait, deadEnd,
  forceComplete, goTo, goToMany, jsonCodec,
} from "@superdurable/dex";
import type { Context, Flow, PersistenceSchema, Step, StepDecision, StepOptions } from "@superdurable/dex";
import { fieldworkNumberForPanel, identifier, object, requiredText } from "./domain.js";
import type { Outcome, ReportRow, StudyReport } from "./domain.js";
import type { FieldworkAccess } from "./fieldwork-access.js";

export type StudyInput = {
  studyNumber: string;
  questionnaire: string;
  kind: "full" | "quick";
  panels: string[];
};

export function readStudy(value: unknown): StudyInput {
  const { studyNumber, questionnaire, kind, panels } = object(value);
  if (kind !== "full" && kind !== "quick") throw new TypeError("kind must be full or quick");
  if (!Array.isArray(panels) || panels.length < 2 || panels.length > 500) {
    throw new TypeError("panels must contain 2 to 500 panel IDs");
  }
  const panelIds = panels.map((panel) => identifier(panel, "panel ID"));
  if (new Set(panelIds).size !== panelIds.length) throw new TypeError("panel IDs must be unique");
  return {
    studyNumber: identifier(studyNumber, "studyNumber"),
    questionnaire: requiredText(questionnaire, "questionnaire"),
    kind,
    panels: panelIds,
  };
}

const studyCodec = jsonCodec({ typeName: "StudyInput", decode: readStudy });

type Panel = { index: number; panelId: string; fieldworkNumber: string };
type ClaimedPanel = Panel & { runId: string };
type PanelRecord = Panel & { runId?: string; outcome?: Outcome; stopRequested?: boolean };
type PanelEvent =
  | { kind: "started"; index: number; runId: string }
  | { kind: "ended"; index: number; outcome: Outcome };

export type StudyProgress = {
  studyNumber: string;
  kind: StudyInput["kind"];
  phase: "fieldwork" | "closing" | "closed";
  panels: PanelRecord[];
};

export const studyInput = new Attribute("study-input", studyCodec);
export const studyProgress = new Attribute("study-progress", jsonCodec<StudyProgress>());
export const studyReport = new Attribute("study-report", jsonCodec<StudyReport>());
const events = new Channel("study-panel-events", jsonCodec<PanelEvent>());
const panelCodec = jsonCodec<Panel>();
const claimedPanelCodec = jsonCodec<ClaimedPanel>();
const batchCodec = jsonCodec<{ indexes: number[] }>();
const OBSERVATION_BATCH_SIZE = 20;

function makeReport(state: StudyProgress): StudyReport {
  const ended: ReportRow[] = [];
  const stopped: string[] = [];
  for (const panel of state.panels) {
    const { panelId, fieldworkNumber, outcome } = panel;
    if (state.kind === "quick" && outcome?.status === "stopped" && outcome.reason === "quick") {
      stopped.push(fieldworkNumber);
    } else if (outcome?.status === "completed") {
      ended.push({ panelId, fieldworkNumber, ...outcome });
    } else {
      ended.push({ panelId, fieldworkNumber, status: "failed" });
    }
  }
  return state.kind === "full"
    ? { studyNumber: state.studyNumber, kind: "full", panels: ended }
    : { studyNumber: state.studyNumber, kind: "quick", endedPanels: ended, stoppedFieldworkNumbers: stopped };
}

// dex:group group-id:coordination group-label:"Study coordination"
// dex:explanation text:"Create the panel roster and launch independent fieldwork starts."
class BeginStudy implements Step<StudyInput> {
  readonly inputCodec = studyCodec;

  getStepType() { return "BeginStudy"; }

  execute(context: Context, input: StudyInput): StepDecision {
    const panels = input.panels.map((panelId, index) => ({
      index, panelId, fieldworkNumber: fieldworkNumberForPanel(context.runId, panelId),
    }));
    studyProgress.set(context, { studyNumber: input.studyNumber, kind: input.kind, phase: "fieldwork", panels });
    const starts = panels.map((panel) => StepMovement.of(StartStudyPanel, panel));
    const watches: StepMovement<{ indexes: number[] }>[] = [];
    for (let start = 0; start < panels.length; start += OBSERVATION_BATCH_SIZE) {
      const indexes = panels.slice(start, start + OBSERVATION_BATCH_SIZE).map((panel) => panel.index);
      watches.push(StepMovement.of(ObserveStudyPanels, { indexes }));
    }
    return goToMany(StepMovement.of(CoordinateStudy, input), ...starts, ...watches);
  }
}

// dex:group group-id:panels group-label:"Track panel fieldwork"
// dex:explanation text:"Start and claim one fieldwork run for the study panel."
class StartStudyPanel implements Step<Panel> {
  readonly inputCodec = panelCodec;

  constructor(private readonly fieldwork: FieldworkAccess) {}

  getStepType() { return "StartStudyPanel"; }

  getStepOptions(): StepOptions {
    return { executeFailure: ExecuteFailure.proceedTo(RetryStudyPanelStart) };
  }

  async execute(context: Context, panel: Panel): Promise<StepDecision> {
    const { fieldworkNumber, panelId, index } = panel;
    const { questionnaire } = studyInput.get(context)!;
    const runId = await this.fieldwork.startForStudy({
      fieldworkNumber, panelId, questionnaire, studyRunId: context.runId,
    });
    events.publish(context, { kind: "started", index, runId });
    return deadEnd();
  }
}

// dex:group group-id:panels group-label:"Track panel fieldwork"
// dex:explanation text:"Reconcile a batch of claimed runs and send each terminal outcome to the study."
class ObserveStudyPanels implements Step<{ indexes: number[] }> {
  readonly inputCodec = batchCodec;

  constructor(private readonly fieldwork: FieldworkAccess, private readonly intervalMs: number) {}

  getStepType() { return "ObserveStudyPanels"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 45_000,
      heartbeatTimeoutMs: 45_000,
      executeFailure: ExecuteFailure.proceedTo(RetryStudyPanelObservation),
    };
  }

  waitFor(): Wait { return Wait.until(Timer.byDuration(this.intervalMs, "fieldwork-outcome")); }

  async execute(context: Context, { indexes }: { indexes: number[] }): Promise<StepDecision> {
    const { panels } = studyProgress.get(context)!;
    const checks = await Promise.all(indexes.map(async (index) => {
      const panel = panels[index];
      if (panel.outcome) return { index, done: true };
      if (!panel.runId) return { index, done: false };
      try {
        const outcome = await this.fieldwork.terminalOutcome(panel.fieldworkNumber, panel.runId);
        return { index, done: outcome !== undefined, outcome };
      } catch (error: unknown) {
        if (!(error instanceof DexServiceError)) throw error;
        // Treat unavailable reads as unknown and check these runs on the next scan.
        return { index, done: false };
      }
    }));

    for (const check of checks) {
      if (check.outcome) events.publish(context, { kind: "ended", index: check.index, outcome: check.outcome });
    }
    const remaining = checks.filter((check) => !check.done).map((check) => check.index);
    if (remaining.length === 0) return deadEnd();
    return goTo(ObserveStudyPanels, { indexes: remaining });
  }
}

// dex:group group-id:panels group-label:"Track panel fieldwork"
// dex:explanation text:"Keep the panel start scheduled during a prolonged Dex outage."
class RetryStudyPanelStart implements Step<Panel> {
  readonly inputCodec = panelCodec;

  getStepType() { return "RetryStudyPanelStart"; }

  waitFor(): Wait { return Wait.until(Timer.byDuration(60_000, "retry-fieldwork-start")); }

  execute(_context: Context, panel: Panel): StepDecision { return goTo(StartStudyPanel, panel); }
}

// dex:group group-id:panels group-label:"Track panel fieldwork"
// dex:explanation text:"Resume outcome reconciliation after a prolonged Dex outage."
class RetryStudyPanelObservation implements Step<{ indexes: number[] }> {
  readonly inputCodec = batchCodec;

  getStepType() { return "RetryStudyPanelObservation"; }

  waitFor(): Wait { return Wait.until(Timer.byDuration(60_000, "retry-fieldwork-outcome")); }

  execute(_context: Context, batch: { indexes: number[] }): StepDecision {
    return goTo(ObserveStudyPanels, batch);
  }
}

// dex:group group-id:coordination group-label:"Study coordination"
// dex:explanation text:"Apply terminal results, start quick-study cleanup at quorum, and publish the report."
class CoordinateStudy implements Step<StudyInput> {
  readonly inputCodec = studyCodec;

  getStepType() { return "CoordinateStudy"; }

  waitFor(): Wait { return Wait.until(events.atLeast(1)); }

  execute(context: Context, input: StudyInput): StepDecision {
    const state = studyProgress.get(context)!;
    for (const event of events.results(context)) {
      const panel = state.panels[event.index];
      if (event.kind === "started") panel.runId = event.runId;
      else panel.outcome = event.outcome;
    }

    const ended = state.panels.filter((panel) => panel.outcome !== undefined).length;
    if (ended === state.panels.length) {
      state.phase = "closed";
      const report = makeReport(state);
      studyReport.set(context, report);
      studyProgress.set(context, state);
      return forceComplete(report);
    }

    const stops: StepMovement<ClaimedPanel>[] = [];
    if (state.kind === "quick" && ended >= Math.ceil(state.panels.length / 2)) {
      state.phase = "closing";
      for (const panel of state.panels) {
        if (panel.runId && !panel.outcome && !panel.stopRequested) {
          stops.push(StepMovement.of(StopStudyPanel, { ...panel, runId: panel.runId }));
          panel.stopRequested = true;
        }
      }
    }
    studyProgress.set(context, state);
    return goToMany(StepMovement.of(CoordinateStudy, input), ...stops);
  }
}

// dex:group group-id:cleanup group-label:"Quick-study cleanup"
// dex:explanation text:"Request a provider stop through the particular fieldwork run claimed by this study."
class StopStudyPanel implements Step<ClaimedPanel> {
  readonly inputCodec = claimedPanelCodec;

  constructor(private readonly fieldwork: FieldworkAccess) {}

  getStepType() { return "StopStudyPanel"; }

  getStepOptions(): StepOptions {
    return { executeFailure: ExecuteFailure.proceedTo(RetryStudyPanelStop) };
  }

  async execute(_context: Context, panel: ClaimedPanel): Promise<StepDecision> {
    await this.fieldwork.requestStop(panel.fieldworkNumber, panel.runId, "quick");
    return deadEnd();
  }
}

// dex:group group-id:cleanup group-label:"Quick-study cleanup"
// dex:explanation text:"Keep the fieldwork stop scheduled until the request is accepted or the run ends."
class RetryStudyPanelStop implements Step<ClaimedPanel> {
  readonly inputCodec = claimedPanelCodec;

  getStepType() { return "RetryStudyPanelStop"; }

  waitFor(): Wait { return Wait.until(Timer.byDuration(60_000, "retry-fieldwork-stop")); }

  execute(_context: Context, panel: ClaimedPanel): StepDecision { return goTo(StopStudyPanel, panel); }
}

export class StudyFlow implements Flow<StudyInput> {
  private readonly begin = new BeginStudy();
  private readonly start: StartStudyPanel;
  private readonly observe: ObserveStudyPanels;
  private readonly retryStart = new RetryStudyPanelStart();
  private readonly retryObservation = new RetryStudyPanelObservation();
  private readonly coordinate = new CoordinateStudy();
  private readonly stop: StopStudyPanel;
  private readonly retryStop = new RetryStudyPanelStop();

  constructor(fieldwork: FieldworkAccess, intervalMs: number) {
    this.start = new StartStudyPanel(fieldwork);
    this.observe = new ObserveStudyPanels(fieldwork, intervalMs);
    this.stop = new StopStudyPanel(fieldwork);
  }

  getFlowType() { return "StudyFlow"; }

  getSteps(): StepList<StudyInput> {
    return StepList.startStep(this.begin).otherSteps(
      this.start, this.observe, this.retryStart, this.retryObservation, this.coordinate, this.stop, this.retryStop,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [studyInput, studyProgress, studyReport], channels: [events] };
  }
}
