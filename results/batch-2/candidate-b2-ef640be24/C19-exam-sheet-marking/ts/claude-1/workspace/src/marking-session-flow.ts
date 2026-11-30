import {
  Attribute,
  Channel,
  IdReusePolicy,
  LongPollTimeoutError,
  StepList,
  StepMovement,
  Wait,
  declareRPCMethod,
  forceCompleteIfChannelsEmpty,
  goTo,
  goToMany,
  jsonCodec,
  stringCodec,
  ExecuteFailure,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { ClientHolder } from "./client-holder.js";
import {
  gradingNumberOf,
  gradingResultCodec,
  parseSheet,
  sheetCodec,
  type Sheet,
  type SheetGradingFlow,
} from "./grading-flow.js";

/** Scoring license: at most this many sheets of one session graded at the same time. */
export const MAX_CONCURRENT_GRADINGS = 10;
/** At most this many sheets wait in one session. */
export const MAX_WAITING_SHEETS = 2000;

export interface SessionStart {
  readonly sheets: readonly { readonly sheetId: string; readonly scanRef: string }[];
}

export interface SessionCounts {
  readonly waiting: number;
  readonly grading: number;
  readonly graded: number;
  readonly failed: number;
}

export type SubmitOutcome =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: "full" | "invalid-sheet" };

export interface SessionSummary {
  readonly graded: number;
  readonly failed: number;
}

interface Progress {
  readonly grading: number;
  readonly graded: number;
  readonly failed: number;
}

interface SlotInput {
  readonly slot: number;
}

interface GradingAssignment {
  readonly slot: number;
  readonly gradingNumber: string;
}

const progressCodec = jsonCodec<Progress>({
  typeName: "SessionProgress",
  decode: (value) => {
    const c = value as Partial<Progress>;
    if (typeof c.grading !== "number" || typeof c.graded !== "number" || typeof c.failed !== "number") {
      throw new TypeError("invalid SessionProgress");
    }
    return { grading: c.grading, graded: c.graded, failed: c.failed };
  },
});

const sessionStartCodec = jsonCodec<SessionStart>({
  typeName: "SessionStart",
  decode: (value) => {
    const c = value as Partial<SessionStart>;
    if (!Array.isArray(c.sheets)) {
      throw new TypeError("invalid SessionStart");
    }
    return { sheets: c.sheets.map(parseSheet) };
  },
});

const slotCodec = jsonCodec<SlotInput>({
  typeName: "SlotInput",
  decode: (value) => {
    const c = value as Partial<SlotInput>;
    if (typeof c.slot !== "number") {
      throw new TypeError("invalid SlotInput");
    }
    return { slot: c.slot };
  },
});

const assignmentCodec = jsonCodec<GradingAssignment>({
  typeName: "GradingAssignment",
  decode: (value) => {
    const c = value as Partial<GradingAssignment>;
    if (typeof c.slot !== "number" || typeof c.gradingNumber !== "string") {
      throw new TypeError("invalid GradingAssignment");
    }
    return { slot: c.slot, gradingNumber: c.gradingNumber };
  },
});

const countsCodec = jsonCodec<SessionCounts>({ typeName: "SessionCounts" });
const submitOutcomeCodec = jsonCodec<SubmitOutcome>({ typeName: "SubmitOutcome" });

/** Sheets waiting for a grading slot, in arrival order. Its size is the waiting count. */
const waitingSheets = new Channel("waiting-sheets", sheetCodec);
/** Graded, being-graded, and failed counts. Written only by Steps, under one lock. */
const progress = new Attribute("progress", progressCodec);
/** Serializes admissions so the waiting limit is exact. Holds no value. */
const admission = new Attribute("admission", stringCodec);

function readProgress(context: Context): Progress {
  return progress.get(context) ?? { grading: 0, graded: 0, failed: 0 };
}

/** Moves one sheet from grading to its final count; true when no sheet is being graded. */
function finishGrading(context: Context, outcome: "graded" | "failed"): boolean {
  const current = readProgress(context);
  const next: Progress = {
    grading: current.grading - 1,
    graded: current.graded + (outcome === "graded" ? 1 : 0),
    failed: current.failed + (outcome === "failed" ? 1 : 0),
  };
  progress.set(context, next);
  return next.grading === 0;
}

function summaryOf(context: Context): SessionSummary {
  const { graded, failed } = readProgress(context);
  return { graded, failed };
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Queues the first batch and opens the grading slots."
class OpenSession implements Step<SessionStart> {
  public readonly inputCodec = sessionStartCodec;

  public getStepType(): string {
    return "OpenSession";
  }

  public execute(context: Context, start: SessionStart): StepDecision {
    for (const sheet of start.sheets) {
      waitingSheets.publish(context, sheet);
    }
    progress.set(context, { grading: 0, graded: 0, failed: 0 });
    const slots = Array.from({ length: MAX_CONCURRENT_GRADINGS }, (_, slot) =>
      StepMovement.of(TakeSheet, { slot }),
    );
    return goToMany(...slots);
  }
}

// dex:group group-id:grading group-label:"Grading"
// dex:explanation text:"A free slot takes the next waiting sheet and starts its grading job."
class TakeSheet implements Step<SlotInput> {
  public readonly inputCodec = slotCodec;

  public constructor(
    private readonly clientHolder: ClientHolder,
    private readonly gradingFlow: SheetGradingFlow,
  ) {}

  public getStepType(): string {
    return "TakeSheet";
  }

  public waitFor(_context: Context, _slot: SlotInput): Wait {
    return Wait.until(waitingSheets.forOne());
  }

  public getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [progress.lock()],
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 10 },
    };
  }

  public async execute(context: AsyncContext, input: SlotInput): Promise<StepDecision> {
    const [sheet] = waitingSheets.results(context);
    if (sheet === undefined) {
      return goTo(TakeSheet, input);
    }
    const gradingNumber = gradingNumberOf(context.flowId, sheet.sheetId);
    // Idempotent start: a retry of this Step attaches to the same grading job.
    await this.clientHolder.get().startFlow(this.gradingFlow, gradingNumber, sheet, {
      requestId: `start-${gradingNumber}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
    const current = readProgress(context);
    progress.set(context, { ...current, grading: current.grading + 1 });
    return goTo(GradeSheet, { slot: input.slot, gradingNumber });
  }
}

// dex:group group-id:grading group-label:"Grading"
// dex:explanation text:"Waits for the sheet's grading job, counts it, then frees the slot or ends the session."
class GradeSheet implements Step<GradingAssignment> {
  public readonly inputCodec = assignmentCodec;

  public constructor(private readonly clientHolder: ClientHolder) {}

  public getStepType(): string {
    return "GradeSheet";
  }

  public getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [progress.lock()],
      executeMethodTimeoutMs: 3 * 60 * 60_000,
      heartbeatTimeoutMs: 2 * 60_000,
      executeRetry: { maximumAttempts: 10 },
      executeFailure: ExecuteFailure.proceedTo(CountLostGrading),
    };
  }

  public async execute(context: AsyncContext, assignment: GradingAssignment): Promise<StepDecision> {
    const outcome = await this.awaitGrading(context, assignment.gradingNumber);
    const isIdle = finishGrading(context, outcome);
    // The session ends only if no sheet waits and none is graded. Dex checks the Channel
    // atomically, so a sheet accepted at this moment sends the slot back to work instead.
    return isIdle
      ? forceCompleteIfChannelsEmpty(summaryOf(context), StepMovement.of(TakeSheet, { slot: assignment.slot }), waitingSheets)
      : goTo(TakeSheet, { slot: assignment.slot });
  }

  /** Polls the grading job with short long-polls and heartbeats (grading takes up to an hour). */
  private async awaitGrading(context: AsyncContext, gradingNumber: string): Promise<"graded" | "failed"> {
    const client = this.clientHolder.get();
    while (!context.cancellationSignal.aborted) {
      try {
        const result = await client.waitForFlow(gradingNumber, 30_000);
        if (result.status !== "completed") {
          return "failed";
        }
        return result.singleOutput(gradingResultCodec).status;
      } catch (error: unknown) {
        if (!(error instanceof LongPollTimeoutError)) {
          throw error;
        }
        await context.recordHeartbeat("waiting", stringCodec);
      }
    }
    throw new Error(`canceled while waiting for ${gradingNumber}`);
  }
}

// dex:group group-id:grading group-label:"Grading"
// dex:explanation text:"Counts a sheet whose grading job could not be followed as failed and frees the slot."
class CountLostGrading implements Step<GradingAssignment> {
  public readonly inputCodec = assignmentCodec;

  public getStepType(): string {
    return "CountLostGrading";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [progress.lock()] };
  }

  public execute(context: Context, assignment: GradingAssignment): StepDecision {
    const isIdle = finishGrading(context, "failed");
    return isIdle
      ? forceCompleteIfChannelsEmpty(summaryOf(context), StepMovement.of(TakeSheet, { slot: assignment.slot }), waitingSheets)
      : goTo(TakeSheet, { slot: assignment.slot });
  }
}

/** One Flow per marking session. Its Flow ID is derived from the session number. */
export class MarkingSessionFlow implements Flow<SessionStart> {
  private readonly openSession = new OpenSession();
  private readonly takeSheet: TakeSheet;
  private readonly gradeSheet: GradeSheet;
  private readonly countLostGrading = new CountLostGrading();

  public constructor(clientHolder: ClientHolder, gradingFlow: SheetGradingFlow) {
    this.takeSheet = new TakeSheet(clientHolder, gradingFlow);
    this.gradeSheet = new GradeSheet(clientHolder);
  }

  public getFlowType(): string {
    return "MarkingSessionFlow";
  }

  public getSteps(): StepList<SessionStart> {
    return StepList.startStep(this.openSession).otherSteps(this.takeSheet, this.gradeSheet, this.countLostGrading);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [progress, admission], channels: [waitingSheets] };
  }

  /** Accepts a sheet from a scanning station, or says why not. A closed session rejects the call. */
  public submitSheet(context: Context, sheet: Sheet): RPCResult<SubmitOutcome> {
    if (sheet.sheetId === "" || sheet.sheetId.includes("/")) {
      return { output: { accepted: false, reason: "invalid-sheet" } };
    }
    if (waitingSheets.size(context) >= MAX_WAITING_SHEETS) {
      return { output: { accepted: false, reason: "full" } };
    }
    waitingSheets.publish(context, sheet);
    return { output: { accepted: true } };
  }

  /** Read-only view for marking leads. */
  public getSessionCounts(context: Context): RPCResult<SessionCounts> {
    const { grading, graded, failed } = readProgress(context);
    return { output: { waiting: waitingSheets.size(context), grading, graded, failed } };
  }
}

declareRPCMethod(MarkingSessionFlow, "submitSheet", {
  inputCodec: sheetCodec,
  outputCodec: submitOutcomeCodec,
  lockAttributes: [admission.lock()],
});
declareRPCMethod(MarkingSessionFlow, "getSessionCounts", { outputCodec: countsCodec });
