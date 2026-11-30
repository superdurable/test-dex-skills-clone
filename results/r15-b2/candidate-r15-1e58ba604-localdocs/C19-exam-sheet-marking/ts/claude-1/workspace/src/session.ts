import {
  Attribute, AttributeMap, Channel, FlowAlreadyStartedError, IdReusePolicy, InitialAttribute,
  LongPollTimeoutError, Flow, StepList, StepMovement, Wait, declareRPCMethod, doubleCodec,
  forceComplete, goTo, goToMany,
  type AsyncContext, type Client, type Context, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { GradingFlow, gradingSession } from "./grading.js";
import {
  CHANNEL_CAPACITY, MAX_CONCURRENT_GRADING, MAX_WAITING,
  admitReplyCodec, countsCodec, gradingNumberFor, queuedSheetCodec, sessionStartCodec,
  sheetInputCodec, sheetRecordCodec, workItemCodec, workResultCodec,
  type AdmitOutcome, type AdmitReply, type Counts, type SessionStart, type SheetInput, type WorkItem,
  type WorkResult,
} from "./models.js";

// All counters move together under this one lock, so admission, grading starts and the
// "nothing left" check are serialized and no accepted sheet can be missed by the close.
export const counts = new Attribute("counts", countsCodec);
export const sheets = new AttributeMap("sheets", sheetRecordCodec);
// A Channel holds at most 1000 pending messages; the waiting list (2000) uses two.
export const queueA = new Channel("waiting-a", queuedSheetCodec);
export const queueB = new Channel("waiting-b", queuedSheetCodec);

const INITIAL_COUNTS: Counts = { phase: "opening", waiting: 0, grading: 0, graded: 0, failed: 0 };
export const initialCountsAttribute = (): InitialAttribute<Counts> => InitialAttribute.of(counts, INITIAL_COUNTS);

/** Admission logic shared by the start Step and the admission RPC. Runs under the counts lock. */
function admit(
  context: Context,
  batch: readonly SheetInput[],
  alreadyKnown: (sheetId: string) => boolean,
): AdmitReply {
  const current = counts.get(context) ?? INITIAL_COUNTS;
  let waiting = current.waiting;
  let sizeA = queueA.size(context);
  let sizeB = queueB.size(context);
  const seen = new Set<string>();
  const results: AdmitOutcome[] = [];
  for (const sheet of batch) {
    if (seen.has(sheet.sheetId) || alreadyKnown(sheet.sheetId)) {
      results.push("duplicate");
      continue;
    }
    if (waiting >= MAX_WAITING || (sizeA >= CHANNEL_CAPACITY && sizeB >= CHANNEL_CAPACITY)) {
      results.push("full");
      continue;
    }
    seen.add(sheet.sheetId);
    if (sizeA < CHANNEL_CAPACITY) {
      queueA.publish(context, sheet);
      sizeA++;
    } else {
      queueB.publish(context, sheet);
      sizeB++;
    }
    sheets.set(context, sheet.sheetId, {
      sheetId: sheet.sheetId,
      candidateNumber: sheet.candidateNumber,
      gradingNumber: "",
      status: "waiting",
    });
    waiting++;
    results.push("accepted");
  }
  if (waiting !== current.waiting) {
    counts.set(context, { ...current, waiting });
  }
  return { session: current.phase, results };
}

class OpenSession implements Step<SessionStart> {
  public readonly inputCodec = sessionStartCodec;

  public constructor(private readonly gradeNext: () => GradeNext) {}

  public getStepType(): string {
    return "OpenSession";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [counts.lock()] };
  }

  public execute(context: Context, start: SessionStart): StepDecision {
    // Until this commits the session is "opening": the admission RPC tells stations to send again.
    // Duplicates inside the first batch are dropped; nothing else can be admitted before this runs.
    admit(context, start.sheets, () => false);
    const current = counts.get(context) ?? INITIAL_COUNTS;
    if (current.waiting === 0) {
      // Nothing waiting and nothing being graded: the session ends by itself.
      counts.set(context, { ...current, phase: "ended" });
      return forceComplete(JSON.stringify({ ...current, phase: "ended" }));
    }
    counts.set(context, { ...current, phase: "open" });
    const workers = Array.from({ length: MAX_CONCURRENT_GRADING }, (_, slot) =>
      StepMovement.of(this.gradeNext(), slot),
    );
    return goToMany(...workers);
  }
}

/** One of ten slots: takes one waiting sheet at a time, so at most 10 are graded at once. */
class GradeNext implements Step<number> {
  public readonly inputCodec = doubleCodec;

  public constructor(private readonly startGrading: () => StartGrading) {}

  public getStepType(): string {
    return "GradeNext";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [counts.lock()] };
  }

  public waitFor(_context: Context, _slot: number): Wait {
    return Wait.anyOf(queueA.forOne(), queueB.forOne());
  }

  public execute(context: Context, slot: number): StepDecision {
    const sheet = queueA.results(context)[0] ?? queueB.results(context)[0];
    if (sheet === undefined) {
      throw new Error("no waiting sheet was consumed");
    }
    const sessionNumber = context.flowId;
    const gradingNumber = gradingNumberFor(sessionNumber, sheet.sheetId);
    const current = counts.get(context) ?? INITIAL_COUNTS;
    counts.set(context, { ...current, waiting: current.waiting - 1, grading: current.grading + 1 });
    sheets.set(context, sheet.sheetId, {
      sheetId: sheet.sheetId,
      candidateNumber: sheet.candidateNumber,
      gradingNumber,
      status: "grading",
    });
    return goTo(this.startGrading(), { slot, sheet, gradingNumber });
  }
}

/** Starts the sheet's own grading job. No lock is held while calling Dex. */
class StartGrading implements Step<WorkItem> {
  public readonly inputCodec = workItemCodec;

  public constructor(
    private readonly client: () => Client,
    private readonly gradingFlow: GradingFlow,
    private readonly awaitGrading: () => AwaitGrading,
  ) {}

  public getStepType(): string {
    return "StartGrading";
  }

  public async execute(context: Context, item: WorkItem): Promise<StepDecision> {
    try {
      await this.client().startFlow(
        this.gradingFlow,
        item.gradingNumber,
        {
          gradingNumber: item.gradingNumber,
          sessionNumber: context.flowId,
          sheetId: item.sheet.sheetId,
          candidateNumber: item.sheet.candidateNumber,
        },
        {
          requestId: `start:${item.gradingNumber}`,
          ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.DISALLOW,
          attributes: [InitialAttribute.of(gradingSession, context.flowId)],
        },
      );
    } catch (error: unknown) {
      // The grading job already exists under this number (earlier attempt): follow it.
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return goTo(this.awaitGrading(), item);
  }
}

/** Follows the grading job's own run status until it closes. No lock is held. */
class AwaitGrading implements Step<WorkItem> {
  public readonly inputCodec = workItemCodec;

  public constructor(
    private readonly client: () => Client,
    private readonly recordResult: () => RecordResult,
  ) {}

  public getStepType(): string {
    return "AwaitGrading";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 2 * 60_000 };
  }

  public async execute(_context: AsyncContext, item: WorkItem): Promise<StepDecision> {
    let result;
    try {
      result = await this.client().waitForFlow(item.gradingNumber, 30_000);
    } catch (error: unknown) {
      if (error instanceof LongPollTimeoutError) {
        return goTo(this, item); // still being graded: a normal loop, not a retry
      }
      throw error;
    }
    const outcome: WorkResult =
      result.status === "completed"
        ? { ...item, outcome: "graded", score: result.singleOutput(doubleCodec) }
        : { ...item, outcome: "failed" };
    return goTo(this.recordResult(), outcome);
  }
}

class RecordResult implements Step<WorkResult> {
  public readonly inputCodec = workResultCodec;

  public constructor(private readonly gradeNext: () => GradeNext) {}

  public getStepType(): string {
    return "RecordResult";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [counts.lock()] };
  }

  public execute(context: Context, result: WorkResult): StepDecision {
    const current = counts.get(context) ?? INITIAL_COUNTS;
    const graded = result.outcome === "graded";
    const next: Counts = {
      ...current,
      grading: current.grading - 1,
      graded: current.graded + (graded ? 1 : 0),
      failed: current.failed + (graded ? 0 : 1),
    };
    sheets.set(context, result.sheet.sheetId, {
      sheetId: result.sheet.sheetId,
      candidateNumber: result.sheet.candidateNumber,
      gradingNumber: result.gradingNumber,
      status: graded ? "graded" : "failed",
      score: result.score,
    });
    if (next.waiting === 0 && next.grading === 0) {
      // Same lock as admission: every accepted sheet is already counted, so none is lost here.
      const ended: Counts = { ...next, phase: "ended" };
      counts.set(context, ended);
      return forceComplete(JSON.stringify(ended));
    }
    counts.set(context, next);
    return goTo(this.gradeNext(), result.slot);
  }
}

export class MarkingSessionFlow implements Flow<SessionStart> {
  private readonly openSession: OpenSession;
  private readonly gradeNext: GradeNext;
  private readonly startGrading: StartGrading;
  private readonly awaitGrading: AwaitGrading;
  private readonly recordResult: RecordResult;

  public constructor(client: () => Client, gradingFlow: GradingFlow) {
    this.openSession = new OpenSession(() => this.gradeNext);
    this.gradeNext = new GradeNext(() => this.startGrading);
    this.startGrading = new StartGrading(client, gradingFlow, () => this.awaitGrading);
    this.awaitGrading = new AwaitGrading(client, () => this.recordResult);
    this.recordResult = new RecordResult(() => this.gradeNext);
  }

  public getFlowType(): string {
    return "MarkingSessionFlow";
  }

  public getSteps(): StepList<SessionStart> {
    return StepList.startStep(this.openSession).otherSteps(
      this.gradeNext,
      this.startGrading,
      this.awaitGrading,
      this.recordResult,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [counts, sheets], channels: [queueA, queueB] };
  }

  /** Admission of a burst of sheets from a scanning station. Fails at once with a lock conflict when busy. */
  public admitSheets(context: Context, batch: readonly SheetInput[]): RPCResult<AdmitReply> {
    const current = counts.get(context) ?? INITIAL_COUNTS;
    if (current.phase !== "open") {
      return { output: { session: current.phase, results: [] } };
    }
    return { output: admit(context, batch, (id) => sheets.get(context, id) !== undefined) };
  }
}

declareRPCMethod(MarkingSessionFlow, "admitSheets", {
  inputCodec: sheetInputCodec,
  outputCodec: admitReplyCodec,
  lockAttributes: [counts.lock()],
});

