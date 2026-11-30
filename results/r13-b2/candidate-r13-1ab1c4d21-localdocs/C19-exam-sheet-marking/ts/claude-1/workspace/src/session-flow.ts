import {
  Client, FlowAlreadyStartedError, StepList, Timer, StepMovement, Wait,
  declareRPCMethod, forceComplete, goTo, goToMany, jsonCodec, voidCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { gradeResultCodec, type SheetGradingFlow } from "./grading-flow.js";
import {
  CHANNEL_CAPACITY, MAX_CONCURRENT_GRADINGS, MAX_WAITING, acceptedSheets, gradingNumber, sessionState,
  sheetCodec, waitingA, waitingB,
  type AdmitResult, type GradeOutcome, type GradeRequest, type Sheet, type SessionState, type StartInput,
} from "./model.js";

const GRADING_POLL_MS = 15_000;

// dex:group group-id:setup group-label:"Setup"
// dex:explanation text:"Queues the first batch of sheets and opens the ten grading lanes."
class OpenSession implements Step<StartInput> {
  public readonly inputCodec = jsonCodec<StartInput>();

  public getStepType(): string {
    return "OpenSession";
  }

  public execute(context: Context, input: StartInput): StepDecision {
    // State and the accepted-sheet record were written atomically with the start (see initialSessionState).
    // The input holds distinct sheets; the first CHANNEL_CAPACITY wait in channel A, the rest in B.
    input.sheets.forEach((sheet, index) => (index < CHANNEL_CAPACITY ? waitingA : waitingB).publish(context, sheet));
    return goToMany(
      ...Array.from({ length: MAX_CONCURRENT_GRADINGS }, () => StepMovement.of(TakeSheet, undefined)),
    );
  }
}

// dex:group group-id:lane group-label:"Grading lane"
// dex:explanation text:"Takes the next waiting sheet and counts it as being graded."
class TakeSheet implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string {
    return "TakeSheet";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [sessionState.lock()] };
  }

  public waitFor(): Wait {
    return Wait.anyOf(waitingA.forOne(), waitingB.forOne());
  }

  public execute(context: Context): StepDecision {
    const fromA = waitingA.results(context);
    const sheet: Sheet = (fromA.length > 0 ? fromA : waitingB.results(context))[0]!;
    const state = sessionState.get(context)!;
    sessionState.set(context, {
      ...state,
      waiting: state.waiting - 1,
      inProgress: state.inProgress + 1,
      pendingA: fromA.length > 0 ? state.pendingA - 1 : state.pendingA,
      pendingB: fromA.length > 0 ? state.pendingB : state.pendingB - 1,
    });
    return goTo(StartGrading, sheet);
  }
}

// dex:group group-id:lane group-label:"Grading lane"
// dex:explanation text:"Starts the sheet's grading job under its grading number."
class StartGrading implements Step<Sheet> {
  public readonly inputCodec = sheetCodec;

  public constructor(
    private readonly gradingFlow: () => SheetGradingFlow,
    private readonly client: () => Client,
  ) {}

  public getStepType(): string {
    return "StartGrading";
  }

  public async execute(context: AsyncContext, sheet: Sheet): Promise<StepDecision> {
    const sessionNumber = context.flowId;
    const number = gradingNumber(sessionNumber, sheet.sheetId);
    const request: GradeRequest = { sessionNumber, sheetId: sheet.sheetId, candidateNumber: sheet.candidateNumber };
    try {
      await this.client().startFlow(this.gradingFlow(), number, request, {
        requestId: `start-${number}`,
        ignoreAlreadyStarted: true,
      });
    } catch (error) {
      // The grading job already exists, such as after a regrade by a marker: follow it.
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
    return goTo(AwaitGrading, sheet);
  }
}

// dex:group group-id:lane group-label:"Grading lane"
// dex:explanation text:"Waits on a Timer, without holding a Worker, until the grading job ends."
class AwaitGrading implements Step<Sheet> {
  public readonly inputCodec = sheetCodec;

  public constructor(private readonly client: () => Client) {}

  public getStepType(): string {
    return "AwaitGrading";
  }

  public waitFor(): Wait {
    return Wait.until(Timer.byDuration(GRADING_POLL_MS, "grading-poll"));
  }

  public async execute(context: AsyncContext, sheet: Sheet): Promise<StepDecision> {
    const client = this.client();
    const number = gradingNumber(context.flowId, sheet.sheetId);
    const info = await client.describeFlow(number);
    if (info.status === "running") return goTo(AwaitGrading, sheet);
    let outcome: GradeOutcome = { sheetId: sheet.sheetId, ok: false };
    if (info.status === "completed") {
      const result = await client.waitForFlow(number, 10_000);
      if (result.status === "completed") {
        outcome = { sheetId: sheet.sheetId, ok: true, score: result.singleOutput(gradeResultCodec).score };
      }
    }
    return goTo(RecordResult, outcome);
  }
}

// dex:group group-id:lane group-label:"Grading lane"
// dex:explanation text:"Counts the finished sheet and ends the session when nothing is left."
class RecordResult implements Step<GradeOutcome> {
  public readonly inputCodec = jsonCodec<GradeOutcome>();

  public getStepType(): string {
    return "RecordResult";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [sessionState.lock()] };
  }

  public execute(context: Context, outcome: GradeOutcome): StepDecision {
    const state = sessionState.get(context)!;
    const next: SessionState = {
      ...state,
      inProgress: state.inProgress - 1,
      graded: state.graded + (outcome.ok ? 1 : 0),
      failed: state.failed + (outcome.ok ? 0 : 1),
    };
    if (next.waiting === 0 && next.inProgress === 0) {
      // Decided under the same lock admission uses: a sheet admitted earlier is counted as waiting.
      sessionState.set(context, { ...next, ended: true });
      return forceComplete({ graded: next.graded, failed: next.failed });
    }
    sessionState.set(context, next);
    return goTo(TakeSheet, undefined);
  }
}

/** A marking session; its Flow ID is the session number. */
export class MarkingSessionFlow implements Flow<StartInput> {
  private readonly openSession = new OpenSession();
  private readonly takeSheet = new TakeSheet();
  private readonly startGrading: StartGrading;
  private readonly awaitGrading: AwaitGrading;
  private readonly recordResult = new RecordResult();

  public constructor(gradingFlow: () => SheetGradingFlow, client: () => Client) {
    this.startGrading = new StartGrading(gradingFlow, client);
    this.awaitGrading = new AwaitGrading(client);
  }

  public getFlowType(): string {
    return "MarkingSessionFlow";
  }

  public getSteps(): StepList<StartInput> {
    return StepList.startStep(this.openSession).otherSteps(this.takeSheet, this.startGrading, this.awaitGrading, this.recordResult);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [sessionState, acceptedSheets], channels: [waitingA, waitingB] };
  }

  /** Admits one sheet sent by a station. Registered with the state lock and one map-instance load per call. */
  public acceptSheet(context: Context, sheet: Sheet): RPCResult<AdmitResult> {
    const state = sessionState.get(context);
    if (state === undefined || state.ended) return { output: { outcome: "ended" } };
    if (acceptedSheets.get(context, sheet.sheetId) !== undefined) return { output: { outcome: "duplicate" } };
    if (state.waiting >= MAX_WAITING) return { output: { outcome: "full" } };
    const useA = state.pendingA < CHANNEL_CAPACITY;
    if (!useA && state.pendingB >= CHANNEL_CAPACITY) return { output: { outcome: "full" } };
    (useA ? waitingA : waitingB).publish(context, sheet);
    acceptedSheets.set(context, sheet.sheetId, { candidateNumber: sheet.candidateNumber });
    sessionState.set(context, {
      ...state,
      waiting: state.waiting + 1,
      pendingA: state.pendingA + (useA ? 1 : 0),
      pendingB: state.pendingB + (useA ? 0 : 1),
    });
    return { output: { outcome: "accepted" } };
  }
}

declareRPCMethod(MarkingSessionFlow, "acceptSheet", {
  inputCodec: sheetCodec,
  outputCodec: jsonCodec<AdmitResult>(),
  lockAttributes: [sessionState.lock()],
});

