import {
  Attribute, Channel, deadEnd, forceComplete, goTo, goToMany, jsonCodec, StepList,
  StepMovement, Timer, Wait, int64Codec,
  type Client, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision,
} from "@superdurable/dex";
import {
  fingerprint, studyRequestCodec, type FieldworkOutcome, type Panel, type StudyRequest,
} from "./domain.js";
import { readFieldworkOutcome, requestFieldworkStop, startFieldwork } from "./fieldwork-client.js";
import type { FieldworkFlow } from "./fieldwork.js";

interface AdmittedRun {
  index: number;
  fieldworkNumber: string;
  runId: string;
}

type PanelProgress =
  | { status: "pending" | "not_admitted" }
  | { status: "active"; run: AdmittedRun }
  | { status: "ended"; run: AdmittedRun; outcome: FieldworkOutcome }
  | { status: "stopped"; run: AdmittedRun };

interface StudyProgress {
  phase: "running" | "stopping" | "closed";
  panels: PanelProgress[];
}

type FullOutcome = Extract<FieldworkOutcome, { status: "completed" }> | { status: "failed"; reason: string };
export type StudyReport = {
  studyNumber: string;
  notAdmitted: Panel[];
} & (
  | { kind: "full"; ended: (Panel & FullOutcome)[] }
  | { kind: "quick"; ended: (Panel & FieldworkOutcome)[]; stoppedFieldworkNumbers: string[] }
);

type Update =
  | { kind: "not_admitted"; index: number }
  | { kind: "admitted"; index: number; run: AdmittedRun }
  | { kind: "ended" | "reconciled_stop"; index: number; outcome: FieldworkOutcome };

export const studyRequest = new Attribute("request", studyRequestCodec);
export const studyProgress = new Attribute("progress", jsonCodec<StudyProgress>());
export const studyReport = new Attribute("report", jsonCodec<StudyReport>());
const panelUpdates = new Channel("panel-updates", jsonCodec<Update>());
const admittedRunCodec = jsonCodec<AdmittedRun>();

// dex:group group-id:admission group-label:"Admit panels"
// dex:explanation text:"Launch independent admission steps for every panel in the study."
class LaunchPanels implements Step<StudyRequest> {
  readonly inputCodec = studyRequestCodec;
  getStepType() { return "LaunchPanels"; }

  execute(context: Context, request: StudyRequest): StepDecision {
    studyProgress.set(context, {
      phase: "running",
      panels: request.panels.map(() => ({ status: "pending" })),
    });
    return goToMany(
      ...request.panels.map((_, index) => StepMovement.of(AdmitPanel, BigInt(index))),
      StepMovement.of(CollectPanels, undefined),
    );
  }
}

// dex:group group-id:admission group-label:"Admit panels"
// dex:explanation text:"Start or claim matching fieldwork and record a conflict if the number is in use by another request."
class AdmitPanel implements Step<bigint> {
  readonly inputCodec = int64Codec;

  constructor(private readonly client: () => Client, private readonly fieldwork: FieldworkFlow) {}

  getStepType() { return "AdmitPanel"; }

  async execute(context: Context, panelIndex: bigint): Promise<StepDecision> {
    const study = studyRequest.get(context)!;
    const index = Number(panelIndex);
    const panel = study.panels[index]!;
    const client = this.client;
    const runId = await startFieldwork(client(), this.fieldwork, {
      ...panel,
      questionnaire: study.questionnaire,
    }, fingerprint("study-admission", context.runId, index), true);

    if (!runId) {
      panelUpdates.publish(context, { kind: "not_admitted", index });
      return deadEnd();
    }
    const run = { index, fieldworkNumber: panel.fieldworkNumber, runId };
    panelUpdates.publish(context, { kind: "admitted", index, run });
    return goTo(ObservePanel, run);
  }
}

// dex:group group-id:collection group-label:"Collect results"
// dex:explanation text:"Reconcile the specific admitted fieldwork run until its terminal outcome is available."
class ObservePanel implements Step<AdmittedRun> {
  readonly inputCodec = admittedRunCodec;

  constructor(private readonly client: () => Client, private readonly pollMs: number) {}

  getStepType() { return "ObservePanel"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(this.pollMs, "reconcile-fieldwork"));
  }

  async execute(context: Context, run: AdmittedRun): Promise<StepDecision> {
    const client = this.client;
    const outcome = await readFieldworkOutcome(client(), run.fieldworkNumber, run.runId);
    if (!outcome) return goTo(ObservePanel, run);
    panelUpdates.publish(context, { kind: "ended", index: run.index, outcome });
    return deadEnd();
  }
}

// dex:group group-id:collection group-label:"Collect results"
// dex:explanation text:"Count each admitted outcome once, initiate quick-study stops, and save the final report."
class CollectPanels implements Step<void> {
  getStepType() { return "CollectPanels"; }

  waitFor(): Wait {
    return Wait.until(panelUpdates.atLeast(1));
  }

  execute(context: Context): StepDecision {
    const study = studyRequest.get(context)!;
    const previous = studyProgress.get(context)!;
    const panels = [...previous.panels];
    const stops: AdmittedRun[] = [];
    let phase = previous.phase;
    for (const update of panelUpdates.results(context)) {
      const panel = panels[update.index]!;
      switch (update.kind) {
        case "admitted":
          if (panel.status !== "pending") break;
          panels[update.index] = { status: "active", run: update.run };
          if (phase === "stopping") stops.push(update.run);
          break;
        case "not_admitted":
          if (panel.status === "pending") panels[update.index] = { status: "not_admitted" };
          break;
        case "ended":
          if (panel.status === "active" && phase === "running") {
            panels[update.index] = { status: "ended", run: panel.run, outcome: update.outcome };
          }
          break;
        case "reconciled_stop":
          if (panel.status !== "active" || phase !== "stopping") break;
          panels[update.index] = update.outcome.status === "stopped" && update.outcome.reason === "quick-study"
            ? { status: "stopped", run: panel.run }
            : { status: "ended", run: panel.run, outcome: update.outcome };
          break;
      }
    }

    const ended = panels.filter(panel => panel.status === "ended").length;
    if (study.kind === "quick" && phase === "running" && ended >= Math.ceil(panels.length / 2)) {
      phase = "stopping";
      for (const panel of panels) {
        if (panel.status === "active") stops.push(panel.run);
      }
    }

    if (panels.every(panel => panel.status !== "pending" && panel.status !== "active")) {
      const report = buildReport(study, panels);
      studyProgress.set(context, { phase: "closed", panels });
      studyReport.set(context, report);
      return forceComplete(report);
    }

    studyProgress.set(context, { phase, panels });
    if (stops.length > 0) {
      return goToMany(
        ...stops.map(run => StepMovement.of(StopFieldwork, run)),
        StepMovement.of(CollectPanels, undefined),
      );
    }
    return goTo(CollectPanels, undefined);
  }
}

// dex:group group-id:cleanup group-label:"Stop remaining fieldwork"
// dex:explanation text:"Ask each still-active admitted run to stop its respondent payments."
class StopFieldwork implements Step<AdmittedRun> {
  readonly inputCodec = admittedRunCodec;

  constructor(private readonly client: () => Client, private readonly fieldwork: FieldworkFlow) {}

  getStepType() { return "StopFieldwork"; }

  async execute(_context: Context, run: AdmittedRun): Promise<StepDecision> {
    const client = this.client;
    await requestFieldworkStop(client(), this.fieldwork, run.fieldworkNumber, run.runId, "quick-study");
    return goTo(ConfirmFieldworkStop, run);
  }
}

// dex:group group-id:cleanup group-label:"Stop remaining fieldwork"
// dex:explanation text:"Confirm the admitted run has ended and distinguish a quick-study stop from a natural finish."
class ConfirmFieldworkStop implements Step<AdmittedRun> {
  readonly inputCodec = admittedRunCodec;

  constructor(private readonly client: () => Client, private readonly pollMs: number) {}

  getStepType() { return "ConfirmFieldworkStop"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(this.pollMs, "confirm-fieldwork-stop"));
  }

  async execute(context: Context, run: AdmittedRun): Promise<StepDecision> {
    const client = this.client;
    const outcome = await readFieldworkOutcome(client(), run.fieldworkNumber, run.runId);
    if (!outcome) return goTo(ConfirmFieldworkStop, run);
    panelUpdates.publish(context, { kind: "reconciled_stop", index: run.index, outcome });
    return deadEnd();
  }
}

function buildReport(study: StudyRequest, panels: PanelProgress[]): StudyReport {
  const notAdmitted: Panel[] = [];
  const ended: (Panel & FieldworkOutcome)[] = [];
  const stoppedFieldworkNumbers: string[] = [];
  study.panels.forEach((panel, index) => {
    const progress = panels[index]!;
    if (progress.status === "not_admitted") notAdmitted.push(panel);
    if (progress.status === "ended") ended.push({ ...panel, ...progress.outcome });
    if (progress.status === "stopped") stoppedFieldworkNumbers.push(panel.fieldworkNumber);
  });
  const common = { studyNumber: study.studyNumber, notAdmitted };
  if (study.kind === "quick") {
    return { ...common, kind: "quick", ended, stoppedFieldworkNumbers };
  }
  return {
    ...common,
    kind: "full",
    ended: ended.map(panel => panel.status === "stopped"
      ? { ...panel, status: "failed", reason: panel.reason }
      : panel),
  };
}

export class StudyFlow implements Flow<StudyRequest> {
  private readonly launch = new LaunchPanels();
  private readonly collect = new CollectPanels();
  private readonly admit: AdmitPanel;
  private readonly observe: ObservePanel;
  private readonly stop: StopFieldwork;
  private readonly confirmStop: ConfirmFieldworkStop;

  constructor(client: () => Client, fieldwork: FieldworkFlow, pollMs: number) {
    this.admit = new AdmitPanel(client, fieldwork);
    this.observe = new ObservePanel(client, pollMs);
    this.stop = new StopFieldwork(client, fieldwork);
    this.confirmStop = new ConfirmFieldworkStop(client, pollMs);
  }

  getFlowType() { return "Study"; }

  getSteps() {
    return StepList.startStep(this.launch).otherSteps(
      this.admit, this.observe, this.collect, this.stop, this.confirmStop,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [studyRequest, studyProgress, studyReport], channels: [panelUpdates] };
  }
}
