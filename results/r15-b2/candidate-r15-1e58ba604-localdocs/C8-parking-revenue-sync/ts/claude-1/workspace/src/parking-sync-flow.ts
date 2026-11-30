import {
  Attribute, Channel, ChannelMap, ExecuteFailure, Timer, Wait, StepList, StepMovement,
  deadEnd, goTo, goToMany, gracefulComplete, jsonCodec, rpc, booleanCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";

const HOUR = 3_600_000;

export interface SyncInput {
  readonly agreementId: string;
  readonly totalExports: number;
  /** Seconds between scheduled exports; 21600 (6 hours) unless a test shortens it. */
  readonly intervalSeconds?: number;
}

export interface FailedExport {
  readonly exportNumber: number;
  readonly reason: string;
  readonly amountCents: number | null;
  readonly failedAtMs: number;
}

export interface Progress {
  readonly agreementId: string;
  readonly totalExports: number;
  readonly intervalSeconds: number;
  /** Exports whose time has come (scheduled, run now or skipped). */
  readonly scheduledCount: number;
  readonly bookedCount: number;
  readonly skippedCount: number;
  /** Failed exports waiting for the operator's retry-or-skip decision. */
  readonly awaitingDecision: readonly FailedExport[];
  readonly bookings: Readonly<Record<string, string>>;
  readonly skipped: readonly number[];
}

export interface ExportJob { readonly n: number; readonly amountCents: number | null }
interface SchedulerInput { readonly n: number }
interface FinishInput { readonly n: number; readonly outcome: "booked" | "skipped"; readonly bookingId?: string }
export interface FailureDecision { readonly exportNumber: number; readonly decision: "retry" | "skip" }

export const progress = new Attribute<Progress>("progress", jsonCodec<Progress>());
const runNowRequests = new Channel<string>("run-now-requests", jsonCodec<string>());
const skipNextRequests = new Channel<string>("skip-next-requests", jsonCodec<string>());
const retryDecisions = new ChannelMap<string>("retry-decisions", jsonCodec<string>());
const skipDecisions = new ChannelMap<string>("skip-decisions", jsonCodec<string>());

function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
}

export function bookingReference(agreementId: string, n: number): string {
  return `${agreementId}:export:${n}`;
}

// dex:group group-id:setup group-label:"Setup"
// dex:explanation text:"Records the agreement and schedules the first export."
class Begin implements Step<SyncInput> {
  public getStepType(): string { return "Begin"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [progress.lock()] }; }
  public execute(context: Context, input: SyncInput): StepDecision {
    progress.set(context, {
      agreementId: input.agreementId, totalExports: input.totalExports,
      intervalSeconds: input.intervalSeconds ?? 6 * 3600, scheduledCount: 0, bookedCount: 0,
      skippedCount: 0, awaitingDecision: [], bookings: {}, skipped: [],
    });
    if (input.totalExports < 1) return gracefulComplete("no exports");
    return goTo(Scheduler, { n: 1 });
  }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Waits for the 6-hour timer, a run-now or a skip-next request, then starts export n and the wait for n+1."
class Scheduler implements Step<SchedulerInput> {
  public getStepType(): string { return "Scheduler"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [progress.lock()] }; }
  public waitFor(context: Context): Wait {
    const p = progress.get(context);
    const seconds = p?.intervalSeconds ?? 6 * 3600;
    // Each wait starts when the previous decision committed, so a slow export (its own branch)
    // never shifts the rhythm, and run-now / skip-next restart it from that moment.
    return Wait.anyOf(
      Timer.byDuration(seconds * 1000, "next-export"),
      runNowRequests.forOne(),
      skipNextRequests.forOne(),
    );
  }
  public execute(context: Context, input: SchedulerInput): StepDecision {
    const p = progress.get(context)!;
    const skip = !context.hasTimerFired(0)
      && runNowRequests.results(context).length === 0
      && skipNextRequests.results(context).length > 0;
    progress.set(context, { ...p, scheduledCount: input.n });
    const exportMove = skip
      ? StepMovement.of(Finish, { n: input.n, outcome: "skipped" } as FinishInput)
      : StepMovement.of(Collect, { n: input.n, amountCents: null } as ExportJob);
    if (input.n >= p.totalExports) return goToMany(exportMove);
    return goToMany(StepMovement.of(Scheduler, { n: input.n + 1 }), exportMove);
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Reads the takings of the period for export n from the parking meter system."
class Collect implements Step<ExportJob> {
  public getStepType(): string { return "Collect"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 5 * 60_000, heartbeatTimeoutMs: 5 * 60_000,
      executeRetry: { maximumAttempts: 5, totalDurationMs: HOUR },
      executeFailure: ExecuteFailure.proceedTo(RecordFailure),
    };
  }
  public async execute(context: AsyncContext, job: ExportJob): Promise<StepDecision> {
    const p = progress.get(context)!;
    const url = `${baseUrl()}/meters/takings?agreement_id=${encodeURIComponent(p.agreementId)}&export_number=${job.n}`;
    const res = await fetch(url, { signal: AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(60_000)]) });
    const body = (await res.json()) as { amount_cents?: number; error?: string };
    if (!res.ok || typeof body.amount_cents !== "number") throw new Error(`takings read failed: ${res.status} ${body.error ?? ""}`);
    return goTo(Book, { n: job.n, amountCents: body.amount_cents });
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Books the export's takings in the treasury ledger under a fixed reference, with 3 tries."
class Book implements Step<ExportJob> {
  public getStepType(): string { return "Book"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 2.5 * HOUR, heartbeatTimeoutMs: 2.5 * HOUR,
      executeRetry: { maximumAttempts: 3, totalDurationMs: 12 * HOUR },
      executeFailure: ExecuteFailure.proceedTo(RecordFailure),
    };
  }
  public async execute(context: AsyncContext, job: ExportJob): Promise<StepDecision> {
    const p = progress.get(context)!;
    const res = await fetch(`${baseUrl()}/ledger/bookings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reference: bookingReference(p.agreementId, job.n), agreement_id: p.agreementId,
        export_number: job.n, amount_cents: job.amountCents,
      }),
      signal: AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(2 * HOUR + 5 * 60_000)]),
    });
    const body = (await res.json().catch(() => ({}))) as { booking_id?: string; error?: string };
    if (!res.ok || !body.booking_id) throw new Error(`ledger booking failed (${res.status}): ${body.error ?? "unknown error"}`);
    return goTo(Finish, { n: job.n, outcome: "booked", bookingId: body.booking_id } as FinishInput);
  }
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Records which export failed and why, so the on-call operator can see it."
class RecordFailure implements Step<ExportJob> {
  public getStepType(): string { return "RecordFailure"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [progress.lock()] }; }
  public execute(context: Context, job: ExportJob): StepDecision {
    const p = progress.get(context)!;
    const failure: FailedExport = {
      exportNumber: job.n, amountCents: job.amountCents, failedAtMs: Date.now(),
      reason: context.recoveryError?.detail ?? "unknown failure",
    };
    progress.set(context, {
      ...p, awaitingDecision: [...p.awaitingDecision.filter((f) => f.exportNumber !== job.n), failure],
    });
    return goTo(AwaitDecision, job);
  }
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Waits for the operator to retry or skip this failed export, then continues it."
class AwaitDecision implements Step<ExportJob> {
  public getStepType(): string { return "AwaitDecision"; }
  public waitFor(_context: Context, job: ExportJob): Wait {
    return Wait.anyOf(retryDecisions.forOne(String(job.n)), skipDecisions.forOne(String(job.n)));
  }
  public execute(context: Context, job: ExportJob): StepDecision {
    if (retryDecisions.results(context, String(job.n)).length > 0) {
      // A committed amount is reused so the retried booking is identical to the first one.
      return job.amountCents === null ? goTo(Collect, job) : goTo(Book, job);
    }
    return goTo(Finish, { n: job.n, outcome: "skipped" } as FinishInput);
  }
}

// dex:group group-id:finish group-label:"Finish"
// dex:explanation text:"Counts the export as done and completes the agreement after the last one."
class Finish implements Step<FinishInput> {
  public getStepType(): string { return "Finish"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [progress.lock()] }; }
  public execute(context: Context, input: FinishInput): StepDecision {
    const p = progress.get(context)!;
    const next: Progress = input.outcome === "booked"
      ? { ...p, bookedCount: p.bookedCount + 1, bookings: { ...p.bookings, [String(input.n)]: input.bookingId ?? "" } }
      : { ...p, skippedCount: p.skippedCount + 1, skipped: [...p.skipped, input.n] };
    progress.set(context, next);
    if (next.bookedCount + next.skippedCount >= next.totalExports && next.awaitingDecision.length === 0) {
      return gracefulComplete({ booked: next.bookedCount, skipped: next.skippedCount });
    }
    return deadEnd();
  }
}

export class ParkingSyncFlow implements Flow<SyncInput> {
  private readonly begin = new Begin();
  private readonly scheduler = new Scheduler();
  private readonly collect = new Collect();
  private readonly book = new Book();
  private readonly recordFailure = new RecordFailure();
  private readonly awaitDecision = new AwaitDecision();
  private readonly finish = new Finish();

  public getFlowType(): string { return "ParkingSyncFlow"; }
  public getSteps(): StepList<SyncInput> {
    return StepList.startStep(this.begin).otherSteps(
      this.scheduler, this.collect, this.book, this.recordFailure, this.awaitDecision, this.finish,
    );
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [progress],
      channels: [runNowRequests, skipNextRequests, retryDecisions, skipDecisions],
    };
  }

  /** Export the next period right now; the 6-hour rhythm restarts from then. */
  @rpc({ outputCodec: booleanCodec })
  public requestRunNow(context: Context): RPCResult<boolean> {
    const p = progress.get(context);
    if (!p || p.scheduledCount >= p.totalExports) return { output: false };
    runNowRequests.publish(context, "run-now");
    return { output: true };
  }

  /** Skip the next export; it counts as that export and the rhythm restarts from then. */
  @rpc({ outputCodec: booleanCodec })
  public requestSkipNext(context: Context): RPCResult<boolean> {
    const p = progress.get(context);
    if (!p || p.scheduledCount >= p.totalExports) return { output: false };
    skipNextRequests.publish(context, "skip-next");
    return { output: true };
  }

  /** Decide one failed export. False when it is not waiting for a decision. */
  @rpc({ inputCodec: jsonCodec<FailureDecision>(), outputCodec: booleanCodec, lockAttributes: [progress.lock()] })
  public decideFailedExport(context: Context, input: FailureDecision): RPCResult<boolean> {
    const p = progress.get(context);
    if (!p || !p.awaitingDecision.some((f) => f.exportNumber === input.exportNumber)) return { output: false };
    progress.set(context, { ...p, awaitingDecision: p.awaitingDecision.filter((f) => f.exportNumber !== input.exportNumber) });
    (input.decision === "retry" ? retryDecisions : skipDecisions).publish(context, String(input.exportNumber), input.decision);
    return { output: true };
  }
}
