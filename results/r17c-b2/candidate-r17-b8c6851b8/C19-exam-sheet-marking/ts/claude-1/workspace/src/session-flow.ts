import {
  Attribute, AttributeMap, Channel, stringCodec, ExecuteFailure, FlowAlreadyStartedError, IdReusePolicy, LongPollTimeoutError, Wait, StepList, StepMovement, StepRef,
  declareRPCMethod, doubleCodec, forceComplete, goTo, goToMany, jsonCodec,
  type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision,
} from "@superdurable/dex";
import { GradingFlow, type GradingRequest } from "./grading-flow.js";

/** Licensed number of sheets of one session graded at the same time. */
export const MAX_CONCURRENT_GRADINGS = 10;
/** Most sheets that may wait in one session. */
export const MAX_WAITING = 2000;
/** A Channel holds at most 1000 pending messages, so the waiting list is split over two. */
const QUEUE_CAPACITY = 1000;

export interface Sheet {
  readonly sheetId: string;
  readonly candidateNumber: string;
}

export type Admission = "accepted" | "duplicate" | "full" | "not-ready";

export interface SubmitResult {
  readonly results: Record<string, Admission>;
}

export interface SessionStats {
  readonly ready: boolean;
  /** Waiting sheets per queue. */
  readonly queued: readonly [number, number];
  /** Sheets being graded. */
  readonly grading: number;
  /** Sheets whose grading completed. */
  readonly graded: number;
  /** Sheets whose grading job ended without a score. */
  readonly failed: number;
}

export const EMPTY_STATS: SessionStats = { ready: false, queued: [0, 0], grading: 0, graded: 0, failed: 0 };

function parseSheet(value: unknown): Sheet {
  const v = value as Partial<Sheet>;
  if (typeof v?.sheetId !== "string" || typeof v.candidateNumber !== "string") {
    throw new TypeError("invalid Sheet");
  }
  return { sheetId: v.sheetId, candidateNumber: v.candidateNumber };
}
const sheetCodec = jsonCodec<Sheet>({ typeName: "Sheet", decode: parseSheet });
const sheetsCodec = jsonCodec<readonly Sheet[]>({
  typeName: "Sheets",
  decode: (value) => {
    if (!Array.isArray(value)) throw new TypeError("sheets must be an array");
    return value.map(parseSheet);
  },
});
const submitResultCodec = jsonCodec<SubmitResult>();
const statsCodec = jsonCodec<SessionStats>();

interface StartInput {
  readonly sessionNumber: string;
  readonly sheets: readonly Sheet[];
}
const startInputCodec = jsonCodec<StartInput>();

interface Work {
  readonly worker: number;
  readonly sessionNumber: string;
  readonly sheet?: Sheet;
  readonly outcome?: "graded" | "failed";
}
const workCodec = jsonCodec<Work>();

// State. One lock serializes every change of the counters, the queues and the admission record.
export const sessionStats = new Attribute("session-stats", statsCodec);
const sessionLock = new Attribute("session-lock", doubleCodec);
const acceptedSheets = new AttributeMap("accepted-sheets", stringCodec);
const queue0 = new Channel("sheet-queue-0", sheetCodec);
const queue1 = new Channel("sheet-queue-1", sheetCodec);
const queues = [queue0, queue1] as const;

function stats(context: Context): SessionStats {
  return sessionStats.get(context) ?? EMPTY_STATS;
}

export function gradingNumberFor(sessionNumber: string, sheetId: string): string {
  return `GR-${sessionNumber}-${sheetId}`;
}

/** Admits the first batch, then starts the worker Steps and the close check. */
class OpenSession implements Step<StartInput> {
  public readonly inputCodec = startInputCodec;
  public getStepType(): string { return "OpenSession"; }
  public getStepOptions() {
    return { executeLockAttributes: [sessionLock.lock()] };
  }
  public execute(context: Context, input: StartInput): StepDecision {
    const s = stats(context);
    const queued: [number, number] = [s.queued[0], s.queued[1]];
    const seen = new Set<string>();
    for (const sheet of input.sheets) {
      if (seen.has(sheet.sheetId)) continue;
      seen.add(sheet.sheetId);
      const shard = queued[0] <= queued[1] ? 0 : 1;
      queues[shard].publish(context, sheet);
      acceptedSheets.set(context, sheet.sheetId, "1");
      queued[shard]++;
    }
    sessionStats.set(context, { ...s, ready: true, queued });
    const movements = [];
    for (let worker = 0; worker < MAX_CONCURRENT_GRADINGS; worker++) {
      movements.push(StepMovement.of(TAKE, { worker, sessionNumber: input.sessionNumber }));
    }
    return goToMany(...movements);
  }
}

const TAKE = new StepRef("TakeSheet");
const GRADE = new StepRef("GradeSheet");
const FINISH = new StepRef("FinishSheet");

/** One of ten workers: takes one waiting sheet, and records it as being graded. */
class TakeSheet implements Step<Work> {
  public readonly inputCodec = workCodec;
  public getStepType(): string { return "TakeSheet"; }
  public getStepOptions() {
    return { executeLockAttributes: [sessionLock.lock()] };
  }
  public waitFor(_context: Context, _work: Work) {
    return anyOfQueues();
  }
  public execute(context: Context, work: Work): StepDecision {
    const s = stats(context);
    const queued: [number, number] = [s.queued[0], s.queued[1]];
    let sheet: Sheet | undefined;
    for (let i = 0; i < queues.length && sheet === undefined; i++) {
      const [message] = queues[i].results(context);
      if (message !== undefined) {
        sheet = message;
        queued[i]--;
      }
    }
    if (sheet === undefined) {
      return goTo(TAKE, work);
    }
    sessionStats.set(context, { ...s, queued, grading: s.grading + 1 });
    return goTo(GRADE, { ...work, sheet });
  }
}

function anyOfQueues() {
  return Wait.anyOf(queue0.forOne(), queue1.forOne());
}

/** Starts the sheet's grading job (a top-level Flow keyed by grading number) and follows it to its end. */
class GradeSheet implements Step<Work> {
  public readonly inputCodec = workCodec;
  public constructor(private readonly client: () => Client, private readonly gradingFlow: GradingFlow) {}
  public getStepType(): string { return "GradeSheet"; }
  public getStepOptions() {
    return {
      // A grading job runs up to ~6h with its own retries; this Step only follows it.
      executeMethodTimeoutMs: 12 * 3_600_000,
      heartbeatTimeoutMs: 3 * 60_000,
      executeFailure: ExecuteFailureTo(GRADE_FAILED),
    };
  }
  public async execute(context: AsyncContext, work: Work): Promise<StepDecision> {
    const sheet = work.sheet!;
    const client = this.client();
    const gradingNumber = gradingNumberFor(work.sessionNumber, sheet.sheetId);
    const request: GradingRequest = {
      gradingNumber, sessionNumber: work.sessionNumber, sheetId: sheet.sheetId, candidateNumber: sheet.candidateNumber,
    };
    let runId: string | undefined;
    try {
      runId = await client.startFlow(this.gradingFlow, gradingNumber, request, {
        requestId: `start-${gradingNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        timeoutMs: 8 * 3_600_000,
        timeoutPolicy: "fail",
      });
    } catch (error: unknown) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      // Someone else (a marker's regrade) already runs this number: follow that run.
      runId = (await client.describeFlow(gradingNumber)).runId;
    }
    for (;;) {
      if (context.cancellationSignal.aborted) throw new Error("canceled");
      try {
        const result = await client.waitForFlow(gradingNumber, 30_000, runId);
        return goTo(FINISH, { ...work, outcome: result.status === "completed" ? "graded" : "failed" });
      } catch (error: unknown) {
        if (!(error instanceof LongPollTimeoutError)) throw error;
        await context.recordHeartbeat(undefined);
      }
    }
  }
}

/** Reached when following the grading job itself keeps failing. */
class GradeFailed implements Step<Work> {
  public readonly inputCodec = workCodec;
  public getStepType(): string { return "GradeFailed"; }
  public execute(_context: Context, work: Work): StepDecision {
    return goTo(FINISH, { ...work, outcome: "failed" });
  }
}
const GRADE_FAILED = new StepRef("GradeFailed");

/** Records the result and either ends the session or takes the next sheet. */
class FinishSheet implements Step<Work> {
  public readonly inputCodec = workCodec;
  public getStepType(): string { return "FinishSheet"; }
  public getStepOptions() {
    return { executeLockAttributes: [sessionLock.lock()] };
  }
  public execute(context: Context, work: Work): StepDecision {
    const s = stats(context);
    const next: SessionStats = {
      ...s,
      grading: s.grading - 1,
      graded: s.graded + (work.outcome === "graded" ? 1 : 0),
      failed: s.failed + (work.outcome === "failed" ? 1 : 0),
    };
    sessionStats.set(context, next);
    if (next.grading === 0 && next.queued[0] + next.queued[1] === 0) {
      // Decided under the lock that admission also takes: a sheet accepted before this commit
      // is counted above; one arriving after it finds the session ended.
      return forceComplete({ graded: next.graded, failed: next.failed });
    }
    return goTo(TAKE, { worker: work.worker, sessionNumber: work.sessionNumber });
  }
}

function ExecuteFailureTo(target: StepRef) {
  return ExecuteFailure.proceedTo(target);
}

export class SessionFlow implements Flow<StartInput> {
  private readonly open = new OpenSession();
  private readonly take = new TakeSheet();
  private readonly grade: GradeSheet;
  private readonly gradeFailed = new GradeFailed();
  private readonly finish = new FinishSheet();

  public constructor(client: () => Client, gradingFlow: GradingFlow) {
    this.grade = new GradeSheet(client, gradingFlow);
  }

  public getFlowType(): string { return "MarkingSessionFlow"; }

  public getSteps(): StepList<StartInput> {
    return StepList.startStep(this.open).otherSteps(this.take, this.grade, this.gradeFailed, this.finish);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [sessionStats, sessionLock, acceptedSheets],
      channels: [queue0, queue1],
    };
  }

  /**
   * Admission of a burst of sheets from a scanning station. Under the session lock, so that it is
   * serialized with the counters and with the decision to end the session. Per-sheet answers:
   * accepted, duplicate (already accepted earlier), full (send again later).
   * The caller must load the accepted-sheets instances of the batch (see `submitSheetsOptions`).
   */
  public submitSheets(context: Context, sheets: readonly Sheet[]): RPCResult<SubmitResult> {
    const s = stats(context);
    const results: Record<string, Admission> = {};
    if (!s.ready) {
      for (const sheet of sheets) results[sheet.sheetId] = "not-ready";
      return { output: { results } };
    }
    const queued: [number, number] = [s.queued[0], s.queued[1]];
    for (const sheet of sheets) {
      if (results[sheet.sheetId] !== undefined || acceptedSheets.get(context, sheet.sheetId) !== undefined) {
        results[sheet.sheetId] = "duplicate";
        continue;
      }
      const shard = queued[0] <= queued[1] ? 0 : 1;
      if (queued[0] + queued[1] >= MAX_WAITING || queued[shard] >= QUEUE_CAPACITY) {
        results[sheet.sheetId] = "full";
        continue;
      }
      queues[shard].publish(context, sheet);
      acceptedSheets.set(context, sheet.sheetId, "1");
      queued[shard]++;
      results[sheet.sheetId] = "accepted";
    }
    sessionStats.set(context, { ...s, queued });
    return { output: { results } };
  }
}

declareRPCMethod(SessionFlow, "submitSheets", {
  inputCodec: sheetsCodec,
  outputCodec: submitResultCodec,
  lockAttributes: [sessionLock.lock()],
  lockWaitMs: 20_000,
});

export function submitSheetsOptions(sheets: readonly Sheet[]) {
  return { loadAttributeMapInstances: sheets.map((s) => acceptedSheets.load(s.sheetId)) };
}
