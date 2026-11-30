import {
  Attribute,
  ExecuteFailure,
  Join,
  StepList,
  StepMovement,
  forceFail,
  goToMany,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type JoinRound,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
  Wait,
} from "@superdurable/dex";
import type { RenderService } from "./render-service.js";

export const MAX_PHOTOS_PER_ORDER = 200;
const RENDER_ATTEMPT_TIMEOUT_MS = 15 * 60_000;
const RENDER_RETRY_WINDOW_MS = 60 * 60_000;

export interface PhotoToRender {
  readonly photoId: string;
  readonly printSize: string;
  readonly paperType: string;
}

export interface PrintOrder {
  readonly orderId: string;
  readonly photos: readonly PhotoToRender[];
}

export interface PhotoRenderResult {
  readonly photoId: string;
  readonly position: number;
  readonly outcome: "rendered" | "failed";
  readonly renderId?: string;
  readonly fileRef?: string;
  readonly failure?: string;
}

export interface PackingSummary {
  readonly orderId: string;
  readonly photoCount: number;
  readonly results: readonly PhotoRenderResult[];
}

export type OrderStatus = "rendering" | "ready" | "failed" | "rejected";

export interface OrderState {
  readonly status: OrderStatus;
  readonly packingSummary?: PackingSummary;
}

interface RenderRequest {
  readonly orderId: string;
  readonly position: number;
  readonly photo: PhotoToRender;
  readonly round: JoinRound;
}

const printOrderCodec = jsonCodec<PrintOrder>({
  typeName: "PrintOrder",
  decode: (value) => {
    const order = value as Partial<PrintOrder>;
    if (typeof order.orderId !== "string" || !Array.isArray(order.photos)) {
      throw new TypeError("invalid PrintOrder");
    }
    return order as PrintOrder;
  },
});
const renderRequestCodec = jsonCodec<RenderRequest>();
const packingSummaryCodec = jsonCodec<PackingSummary>();
const orderStateCodec = jsonCodec<OrderState>();
const viewCodec = jsonCodec<Record<string, unknown>>();

const orderStatus = new Attribute("order-status", stringCodec);
const packingSummary = new Attribute("packing-summary", packingSummaryCodec);
const photoRendered = new Join("photo-rendered", jsonCodec<PhotoRenderResult>());

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Validate the order and render all of its photos at the same time."
class StartOrder implements Step<PrintOrder> {
  public readonly inputCodec = printOrderCodec;

  public getStepType(): string {
    return "StartOrder";
  }

  public execute(context: Context, order: PrintOrder): StepDecision {
    const distinctIds = new Set(order.photos.map((photo) => photo.photoId));
    if (order.photos.length < 1 || order.photos.length > MAX_PHOTOS_PER_ORDER || distinctIds.size !== order.photos.length) {
      orderStatus.set(context, "rejected");
      return forceFail(`order ${order.orderId} must list 1 to ${MAX_PHOTOS_PER_ORDER} photos with distinct IDs`);
    }
    orderStatus.set(context, "rendering");
    return goToMany(
      ...photoRendered.fork(
        context,
        order.photos.map((photo, position) => (round: JoinRound) =>
          StepMovement.of(RenderPhoto, { orderId: order.orderId, position, photo, round }),
        ),
        (round) => StepMovement.of(AwaitRenders, { orderId: order.orderId, round }),
      ),
    );
  }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Render one photo; retries repeat only this photo."
class RenderPhoto implements Step<RenderRequest> {
  public readonly inputCodec = renderRequestCodec;

  public constructor(private readonly renderService: RenderService) {}

  public getStepType(): string {
    return "RenderPhoto";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: RENDER_ATTEMPT_TIMEOUT_MS,
      executeRetry: {
        initialIntervalMs: 5_000,
        backoffCoefficient: 2,
        maximumIntervalMs: 5 * 60_000,
        maximumAttempts: 100,
        totalDurationMs: RENDER_RETRY_WINDOW_MS,
      },
      executeFailure: ExecuteFailure.proceedTo(RecordRenderFailure),
    };
  }

  public async execute(context: AsyncContext, request: RenderRequest): Promise<StepDecision> {
    const key = `${context.flowId}:${request.position}:${request.photo.photoId}`;
    const outcome = await this.renderService.render(request.photo, key, context.cancellationSignal);
    return photoRendered.endBranch(context, request.round, {
      photoId: request.photo.photoId,
      position: request.position,
      outcome: "rendered",
      renderId: outcome.renderId,
      fileRef: outcome.fileRef,
    });
  }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Record a photo whose retries ran out so the other photos are not held up."
class RecordRenderFailure implements Step<RenderRequest> {
  public readonly inputCodec = renderRequestCodec;

  public getStepType(): string {
    return "RecordRenderFailure";
  }

  public execute(context: Context, request: RenderRequest): StepDecision {
    return photoRendered.endBranch(context, request.round, {
      photoId: request.photo.photoId,
      position: request.position,
      outcome: "failed",
      failure: context.recoveryError?.detail ?? "render failed",
    });
  }
}

// dex:group group-id:packing group-label:"Packing"
// dex:explanation text:"When every photo is rendered, build the packing summary and finish the order."
class AwaitRenders implements Step<{ readonly orderId: string; readonly round: JoinRound }> {
  public readonly inputCodec = jsonCodec<{ readonly orderId: string; readonly round: JoinRound }>();

  public getStepType(): string {
    return "AwaitRenders";
  }

  public waitFor(_context: Context, input: { readonly orderId: string; readonly round: JoinRound }): Wait {
    return Wait.until(photoRendered.forAllBranches(input.round));
  }

  public execute(context: Context, input: { readonly orderId: string; readonly round: JoinRound }): StepDecision {
    // The Join delivers each photo's result exactly once; order them by their position in the order.
    const results = [...photoRendered.branchResults(context, input.round)].sort((a, b) => a.position - b.position);
    const failed = results.filter((result) => result.outcome === "failed");
    if (failed.length > 0) {
      orderStatus.set(context, "failed");
      return forceFail(`order ${input.orderId}: render failed for ${failed.map((result) => result.photoId).join(", ")}`);
    }
    const summary: PackingSummary = { orderId: input.orderId, photoCount: results.length, results };
    packingSummary.set(context, summary);
    orderStatus.set(context, "ready");
    return gracefulComplete(summary);
  }
}

export class PrintOrderFlow implements Flow<PrintOrder> {
  private readonly startOrder = new StartOrder();
  private readonly renderPhoto: RenderPhoto;
  private readonly recordRenderFailure = new RecordRenderFailure();
  private readonly awaitRenders = new AwaitRenders();

  public constructor(renderService: RenderService) {
    this.renderPhoto = new RenderPhoto(renderService);
  }

  public getFlowType(): string {
    return "PrintOrderFlow";
  }

  public getSteps(): StepList<PrintOrder> {
    return StepList.startStep(this.startOrder).otherSteps(this.renderPhoto, this.recordRenderFailure, this.awaitRenders);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [orderStatus, packingSummary], channels: [photoRendered.channelMap] };
  }

  /** Staff read: still rendering or ready, plus the packing summary once ready. */
  @rpc({ outputCodec: orderStateCodec })
  public getOrderState(context: Context): RPCResult<OrderState> {
    return {
      output: {
        status: (orderStatus.get(context) ?? "rendering") as OrderStatus,
        packingSummary: packingSummary.get(context),
      },
    };
  }

  // dex:field attribute-key:order-status value-type:string editable:false description:"Order status" ui-slot:status
  @rpc({ name: "GetDexSummary", outputCodec: viewCodec })
  public getDexSummary(context: Context): RPCResult<Record<string, unknown>> {
    return { output: { "order-status": orderStatus.get(context) ?? null } };
  }

  // dex:field attribute-key:order-status value-type:string editable:false description:"Order status" ui-slot:status
  // dex:field attribute-key:packing-summary value-type:json editable:false description:"Packing summary"
  @rpc({ name: "GetDexDisplay", outputCodec: viewCodec })
  public getDexDisplay(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "order-status": orderStatus.get(context) ?? null,
        "packing-summary": packingSummary.get(context) ?? null,
      },
    };
  }
}
