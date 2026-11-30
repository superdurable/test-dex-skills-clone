import {
  Attribute, ExecuteFailure, Join, StepList, StepMovement, goToMany, gracefulComplete, jsonCodec,
  stringCodec,
  type AsyncContext, type Context, type Flow, type JoinRound, type PersistenceSchema, type Step,
  type StepDecision, type StepOptions, type Wait, Wait as WaitFactory,
} from "@superdurable/dex";
import type { PhotoSpec, RenderService } from "./render-service.js";

export const MAX_PHOTOS = 200;

export interface PrintOrder {
  readonly orderId: string;
  readonly photos: readonly PhotoSpec[];
}

export interface PhotoResult {
  readonly photoId: string;
  readonly index: number;
  readonly outcome: "rendered" | "failed";
  readonly detail: string;
}

export interface PackingSummary {
  readonly orderId: string;
  readonly photoCount: number;
  readonly photos: readonly PhotoResult[];
}

export type OrderState = "rendering" | "ready" | "rejected";

export const orderState = new Attribute("order-state", stringCodec);
export const packingSummary = new Attribute("packing-summary", jsonCodec<PackingSummary>());
export const rejectionReason = new Attribute("rejection-reason", stringCodec);
/** One message per photo per round: each photo's render result, reported exactly once. */
export const photoRendered = new Join<PhotoResult>("photo-rendered", jsonCodec<PhotoResult>());

interface PhotoJob {
  readonly photo: PhotoSpec;
  readonly index: number;
  readonly round: JoinRound;
}

interface PackJob {
  readonly order: PrintOrder;
  readonly round: JoinRound;
}

function validate(order: PrintOrder): string | undefined {
  if (order.photos.length < 1 || order.photos.length > MAX_PHOTOS) {
    return `an order needs 1 to ${MAX_PHOTOS} photos, got ${order.photos.length}`;
  }
  const seen = new Set<string>();
  for (const p of order.photos) {
    if (!p.photoId || !p.printSize || !p.paperType) return "every photo needs photoId, printSize, paperType";
    if (seen.has(p.photoId)) return `duplicate photo ID ${p.photoId}`;
    seen.add(p.photoId);
  }
  return undefined;
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Checks the order and starts one render per photo, all at the same time."
class StartPhotoRenders implements Step<PrintOrder> {
  public getStepType(): string {
    return "StartPhotoRenders";
  }

  public execute(context: Context, order: PrintOrder): StepDecision {
    const problem = validate(order);
    if (problem !== undefined) {
      orderState.set(context, "rejected");
      rejectionReason.set(context, problem);
      return gracefulComplete(`rejected: ${problem}`);
    }
    orderState.set(context, "rendering");
    return goToMany(
      ...photoRendered.fork(
        context,
        order.photos.map((photo, index) => (round: JoinRound) =>
          StepMovement.of(RenderPhoto, { photo, index, round } satisfies PhotoJob)),
        (round) => StepMovement.of(PackOrder, { order, round } satisfies PackJob),
      ),
    );
  }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Renders one photo; a failed render is retried for up to an hour without touching other photos."
class RenderPhoto implements Step<PhotoJob> {
  public constructor(private readonly renderService: RenderService) {}

  public getStepType(): string {
    return "RenderPhoto";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 10 * 60_000,
      heartbeatTimeoutMs: 10 * 60_000,
      executeRetry: { initialIntervalMs: 5_000, backoffCoefficient: 2, totalDurationMs: 60 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordRenderFailure),
    };
  }

  public async execute(context: AsyncContext, job: PhotoJob): Promise<StepDecision> {
    const detail = await this.renderService.renderPhoto(
      job.photo,
      `${context.flowId}:${job.photo.photoId}`,
      context.cancellationSignal,
    );
    return photoRendered.endBranch(context, job.round, {
      photoId: job.photo.photoId, index: job.index, outcome: "rendered", detail,
    });
  }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Reports a photo whose render still failed after an hour, so the order is never stuck."
class RecordRenderFailure implements Step<PhotoJob> {
  public getStepType(): string {
    return "RecordRenderFailure";
  }

  public execute(context: Context, job: PhotoJob): StepDecision {
    return photoRendered.endBranch(context, job.round, {
      photoId: job.photo.photoId, index: job.index, outcome: "failed",
      detail: context.recoveryError?.detail ?? "render failed",
    });
  }
}

// dex:group group-id:packing group-label:"Packing"
// dex:explanation text:"Waits for every photo, then builds the packing summary and finishes the order."
class PackOrder implements Step<PackJob> {
  public getStepType(): string {
    return "PackOrder";
  }

  public waitFor(_context: Context, job: PackJob): Wait {
    return WaitFactory.until(photoRendered.forAllBranches(job.round));
  }

  public execute(context: Context, job: PackJob): StepDecision {
    const photos = [...photoRendered.branchResults(context, job.round)].sort((a, b) => a.index - b.index);
    const summary: PackingSummary = { orderId: job.order.orderId, photoCount: photos.length, photos };
    packingSummary.set(context, summary);
    orderState.set(context, "ready");
    return gracefulComplete(summary);
  }
}

export class PrintOrderFlow implements Flow<PrintOrder> {
  private readonly startPhotoRenders = new StartPhotoRenders();
  private readonly renderPhoto: RenderPhoto;
  private readonly recordRenderFailure = new RecordRenderFailure();
  private readonly packOrder = new PackOrder();

  public constructor(renderService: RenderService) {
    this.renderPhoto = new RenderPhoto(renderService);
  }

  public getFlowType(): string {
    return "PrintOrderFlow";
  }

  public getSteps(): StepList<PrintOrder> {
    return StepList.startStep(this.startPhotoRenders).otherSteps(
      this.renderPhoto, this.recordRenderFailure, this.packOrder,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [orderState, packingSummary, rejectionReason], channels: [photoRendered] };
  }
}
