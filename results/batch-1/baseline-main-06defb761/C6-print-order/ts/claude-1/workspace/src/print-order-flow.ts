import {
  Attribute, ExecuteFailure, Join, StepList, StepMovement, Wait, forceFail, goToMany, gracefulComplete,
  jsonCodec, joinRoundCodec, stringCodec,
  type AsyncContext, type Context, type Flow, type JoinRound, type PersistenceSchema, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  packingSummaryCodec, photoRenderResultCodec, printOrderCodec,
  type OrderStatus, type PackingSummary, type PhotoRenderResult, type PhotoSpec, type PrintOrder,
} from "./types.js";

/** The external render service. Takes minutes per photo; must be idempotent per `requestKey`. */
export interface RenderService {
  renderPhoto(photo: PhotoSpec, requestKey: string, signal: AbortSignal): Promise<{ outputRef: string }>;
}

const ONE_HOUR_MS = 60 * 60_000;
const RENDER_ATTEMPT_TIMEOUT_MS = 15 * 60_000;

export const orderStatus = new Attribute("order-status", stringCodec);
export const packingSummary = new Attribute("packing-summary", packingSummaryCodec);
/** One result per photo branch of the order's single fan-out round. */
const photoRendered = new Join("photo-rendered", photoRenderResultCodec);

interface PhotoBranchInput {
  readonly photo: PhotoSpec;
  readonly round: JoinRound;
}

const photoBranchCodec = jsonCodec<PhotoBranchInput>({ typeName: "PhotoBranchInput" });

class StartRenders implements Step<PrintOrder> {
  public readonly inputCodec = printOrderCodec;
  public getStepType(): string {
    return "StartRenders";
  }
  /** All photos render at the same time: one parallel branch per photo. */
  public execute(context: Context, order: PrintOrder): StepDecision {
    orderStatus.set(context, "rendering" satisfies OrderStatus);
    return goToMany(
      ...photoRendered.fork(
        context,
        order.photos.map((photo) => (round: JoinRound) => StepMovement.of(RenderPhoto, { photo, round })),
        (round) => StepMovement.of(CompleteOrder, round),
      ),
    );
  }
}

/** Each photo retries on its own: only this branch's Step is retried, never another photo's. */
class RenderPhoto implements Step<PhotoBranchInput> {
  public readonly inputCodec = photoBranchCodec;
  public constructor(private readonly renderer: RenderService) {}
  public getStepType(): string {
    return "RenderPhoto";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: RENDER_ATTEMPT_TIMEOUT_MS,
      executeRetry: {
        initialIntervalMs: 5_000,
        maximumIntervalMs: 5 * 60_000,
        totalDurationMs: ONE_HOUR_MS,
      },
      executeFailure: ExecuteFailure.proceedTo(RecordRenderFailure),
    };
  }
  public async execute(context: AsyncContext, input: PhotoBranchInput): Promise<StepDecision> {
    const requestKey = `${context.flowId}:render:${input.photo.photoId}`;
    const { outputRef } = await this.renderer.renderPhoto(input.photo, requestKey, context.cancellationSignal);
    const result: PhotoRenderResult = { photoId: input.photo.photoId, status: "rendered", detail: outputRef };
    return photoRendered.endBranch(context, input.round, result);
  }
}

/** Reached only after the hour of retries is used up; still reports this photo's single result. */
class RecordRenderFailure implements Step<PhotoBranchInput> {
  public readonly inputCodec = photoBranchCodec;
  public getStepType(): string {
    return "RecordRenderFailure";
  }
  public execute(context: Context, input: PhotoBranchInput): StepDecision {
    const detail = context.recoveryError?.detail ?? "render failed";
    return photoRendered.endBranch(context, input.round, {
      photoId: input.photo.photoId,
      status: "failed",
      detail,
    });
  }
}

class CompleteOrder implements Step<JoinRound> {
  public readonly inputCodec = joinRoundCodec;
  public getStepType(): string {
    return "CompleteOrder";
  }
  public waitFor(_context: Context, round: JoinRound) {
    return Wait.until(photoRendered.forAllBranches(round));
  }
  public execute(context: Context, round: JoinRound): StepDecision {
    // The join consumes exactly one result per photo, so each result appears once.
    const results = [...photoRendered.branchResults(context, round)].sort((a, b) =>
      a.photoId < b.photoId ? -1 : a.photoId > b.photoId ? 1 : 0,
    );
    const summary: PackingSummary = {
      orderId: context.flowId,
      photoCount: results.length,
      results,
    };
    packingSummary.set(context, summary);
    if (results.some((r) => r.status !== "rendered")) {
      // Not ready: a photo could not be rendered. Staff see "failed" and the per-photo results.
      orderStatus.set(context, "failed" satisfies OrderStatus);
      return forceFail(`order not ready: ${results.filter((r) => r.status !== "rendered").length} photo(s) failed to render`);
    }
    orderStatus.set(context, "ready" satisfies OrderStatus);
    return gracefulComplete(summary);
  }
}

export class PrintOrderFlow implements Flow<PrintOrder> {
  private readonly startRenders = new StartRenders();
  private readonly renderPhoto: RenderPhoto;
  private readonly recordRenderFailure = new RecordRenderFailure();
  private readonly completeOrder = new CompleteOrder();

  public constructor(renderer: RenderService) {
    this.renderPhoto = new RenderPhoto(renderer);
  }
  public getFlowType(): string {
    return "PrintOrderFlow";
  }
  public getSteps(): StepList<PrintOrder> {
    return StepList.startStep(this.startRenders).otherSteps(
      this.renderPhoto,
      this.recordRenderFailure,
      this.completeOrder,
    );
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [orderStatus, packingSummary], channels: [photoRendered] };
  }
}
