/** MarkingSessionFlow: grade a session's sheets 10 at a time and end when nothing is left. */

import {
  Attribute,
  Channel,
  StepList,
  StepMovement,
  SubFlow,
  Wait,
  booleanCodec,
  doubleCodec,
  forceCompleteIfChannelsEmpty,
  goTo,
  goToMany,
  jsonCodec,
  rpc,
  voidCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import { GradeSheetFlow, examSheetCodec } from "./grade-sheet-flow.js";
import type { ExamSheet } from "./scoring-service.js";

// The scoring license allows this many gradings of one session at the same time.
export const GRADING_LICENSE_LIMIT = 10;
export const MAX_WAITING_SHEETS = 2_000;

export interface MarkingSessionStart {
  readonly sessionNumber: string;
  readonly firstBatch: readonly ExamSheet[];
}

export interface SessionCounts {
  readonly graded: number;
  readonly gradingFailed: number;
  readonly inGrading: number;
  readonly waiting: number;
}

const markingSessionStartCodec = jsonCodec<MarkingSessionStart>({ typeName: "MarkingSessionStart" });
const sessionCountsCodec = jsonCodec<SessionCounts>({ typeName: "SessionCounts" });

// Only TakeNextSheet consumes this Channel.
export const waitingSheets = new Channel("waitingSheets", examSheetCodec);
// Changed only under its own lock, by TakeNextSheet (+1) and GradeSheet (-1).
export const sheetsInGrading = new Attribute("sheetsInGrading", doubleCodec);
export const sheetsGraded = new Attribute("sheetsGraded", doubleCodec);
export const sheetsGradingFailed = new Attribute("sheetsGradingFailed", doubleCodec);
// Locked by the first Step and every send, so the waiting check and the publish never interleave.
export const sheetsAccepted = new Attribute("sheetsAccepted", doubleCodec);

function counterLocks(): StepOptions {
  return {
    executeLockAttributes: [sheetsInGrading.lock(), sheetsGraded.lock(), sheetsGradingFailed.lock()],
  };
}

// dex:group group-id:open group-label:"Open session"
// dex:explanation text:"Queue the first batch and start the 10 grading workers."
class OpenMarkingSession implements Step<MarkingSessionStart> {
  public readonly inputCodec = markingSessionStartCodec;

  public getStepType(): string {
    return "OpenMarkingSession";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [sheetsAccepted.lock()] };
  }

  public execute(context: Context, start: MarkingSessionStart): StepDecision {
    sheetsInGrading.set(context, 0);
    sheetsGraded.set(context, 0);
    sheetsGradingFailed.set(context, 0);
    for (const sheet of start.firstBatch) {
      waitingSheets.publish(context, sheet);
    }
    sheetsAccepted.set(context, (sheetsAccepted.get(context) ?? 0) + start.firstBatch.length);
    if (start.firstBatch.length === 0) {
      // The controller never starts an empty session; a sheet sent before this Step still keeps it open.
      return forceCompleteIfChannelsEmpty(null, StepMovement.of(StartGradingWorkers, undefined), waitingSheets);
    }
    return goTo(StartGradingWorkers, undefined);
  }
}

// dex:group group-id:open group-label:"Open session"
// dex:explanation text:"Start the 10 grading workers."
class StartGradingWorkers implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string {
    return "StartGradingWorkers";
  }

  public execute(_context: Context, _input: void): StepDecision {
    return goToMany(
      ...Array.from({ length: GRADING_LICENSE_LIMIT }, () => StepMovement.of(TakeNextSheet, undefined)),
    );
  }
}

// dex:group group-id:workers group-label:"Grading workers"
// dex:explanation text:"Take the next waiting sheet and count it as being graded."
class TakeNextSheet implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string {
    return "TakeNextSheet";
  }

  public getStepOptions(): StepOptions {
    return counterLocks();
  }

  public waitFor(_context: Context, _input: void): Wait {
    return Wait.until(waitingSheets.forOne());
  }

  public execute(context: Context, _input: void): StepDecision {
    const sheet = waitingSheets.results(context)[0];
    if (sheet === undefined) throw new Error("the waiting sheet is missing");
    sheetsInGrading.set(context, (sheetsInGrading.get(context) ?? 0) + 1);
    return goTo(GradeSheet, sheet);
  }
}

// dex:group group-id:workers group-label:"Grading workers"
// dex:explanation text:"Run the sheet's grading job, count the result, and end the session when idle."
class GradeSheet implements Step<ExamSheet> {
  public readonly inputCodec = examSheetCodec;

  public constructor(private readonly gradeSheetFlow: GradeSheetFlow) {}

  public getStepType(): string {
    return "GradeSheet";
  }

  public getStepOptions(): StepOptions {
    return counterLocks();
  }

  public waitFor(_context: Context, sheet: ExamSheet): Wait {
    return Wait.until(SubFlow.run(this.gradeSheetFlow, sheet));
  }

  public execute(context: Context, _sheet: ExamSheet): StepDecision {
    if (SubFlow.getConditionResults(context).status === "completed") {
      sheetsGraded.set(context, (sheetsGraded.get(context) ?? 0) + 1);
    } else {
      // Markers regrade a failed sheet by its grading number, the child Flow ID.
      sheetsGradingFailed.set(context, (sheetsGradingFailed.get(context) ?? 0) + 1);
    }
    const inGrading = (sheetsInGrading.get(context) ?? 0) - 1;
    sheetsInGrading.set(context, inGrading);
    if (inGrading === 0) {
      // Atomic: a sheet accepted at this moment keeps the session open and is graded.
      return forceCompleteIfChannelsEmpty(null, StepMovement.of(TakeNextSheet, undefined), waitingSheets);
    }
    return goTo(TakeNextSheet, undefined);
  }
}

export class MarkingSessionFlow implements Flow<MarkingSessionStart> {
  private readonly openMarkingSession = new OpenMarkingSession();
  private readonly startGradingWorkers = new StartGradingWorkers();
  private readonly takeNextSheet = new TakeNextSheet();
  private readonly gradeSheet: GradeSheet;

  public constructor(gradeSheetFlow: GradeSheetFlow) {
    this.gradeSheet = new GradeSheet(gradeSheetFlow);
  }

  public getFlowType(): string {
    return "MarkingSessionFlow";
  }

  public getSteps() {
    return StepList.startStep(this.openMarkingSession).otherSteps(
      this.startGradingWorkers,
      this.takeNextSheet,
      this.gradeSheet,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [sheetsInGrading, sheetsGraded, sheetsGradingFailed, sheetsAccepted],
      channels: [waitingSheets],
    };
  }

  /**
   * Accepts a sheet from a scanning station; returns false when the session is full.
   * The lock serializes concurrent sends, so the waiting list never passes 2,000.
   */
  @rpc({ inputCodec: examSheetCodec, outputCodec: booleanCodec, lockAttributes: [sheetsAccepted.lock()] })
  public sendSheet(context: Context, sheet: ExamSheet): RPCResult<boolean> {
    if (waitingSheets.size(context) >= MAX_WAITING_SHEETS) {
      return { output: false };
    }
    waitingSheets.publish(context, sheet);
    sheetsAccepted.set(context, (sheetsAccepted.get(context) ?? 0) + 1);
    return { output: true };
  }

  /** Returns how many sheets are graded, being graded, and waiting. */
  @rpc({ outputCodec: sessionCountsCodec })
  public describeSession(context: Context): RPCResult<SessionCounts> {
    return {
      output: {
        graded: sheetsGraded.get(context) ?? 0,
        gradingFailed: sheetsGradingFailed.get(context) ?? 0,
        inGrading: sheetsInGrading.get(context) ?? 0,
        waiting: waitingSheets.size(context),
      },
    };
  }
}
