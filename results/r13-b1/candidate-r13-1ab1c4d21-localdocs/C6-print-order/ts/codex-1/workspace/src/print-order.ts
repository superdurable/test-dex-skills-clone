import {
  Attribute, ExecuteFailure, Join, StepList, StepMovement, Wait, forceComplete, forceFail,
  goToMany, jsonCodec, joinRoundCodec,
  type Context, type Flow, type JoinRound, type PersistenceSchema, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { parseOrder, type Order, type OrderState, type PackingSummary, type Photo, type RenderResult } from "./order.js";
import { RenderService } from "./render-service.js";

const retryWindowMs = 60 * 60_000;
const renderRequestTimeoutMs = 305_000;
const renderAttemptTimeoutMs = 310_000;

interface RenderInput {
  orderNumber: string;
  photo: Photo;
  index: number;
  round: JoinRound;
}

type PhotoOutcome =
  | { index: number; status: "rendered"; result: RenderResult }
  | { index: number; status: "failed"; photoId: string };

export const orderState = new Attribute("orderState", jsonCodec<OrderState>({ typeName: "OrderState" }));
const rendersFinished = new Join("rendersFinished", jsonCodec<PhotoOutcome>({ typeName: "PhotoOutcome" }));

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Start one independent render branch for each print in the order."
class DispatchPhotos implements Step<Order> {
  readonly inputCodec = jsonCodec<Order>({ typeName: "Order", decode: parseOrder });

  getStepType(): string {
    return "DispatchPhotos";
  }

  execute(context: Context, order: Order): StepDecision {
    return goToMany(
      ...rendersFinished.fork(
        context,
        order.photos.map((photo, index) => (round: JoinRound) =>
          StepMovement.of(RenderPhoto, { orderNumber: order.order_number, photo, index, round }),
        ),
        (round) => StepMovement.of(PackOrder, round),
      ),
    );
  }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Render one print and report its result to the packing join."
class RenderPhoto implements Step<RenderInput> {
  constructor(private readonly service: RenderService) {}

  getStepType(): string {
    return "RenderPhoto";
  }

  getStepOptions(): StepOptions {
    return {
      executeDurability: "sync",
      executeMethodTimeoutMs: renderAttemptTimeoutMs,
      heartbeatTimeoutMs: renderAttemptTimeoutMs,
      executeRetry: {
        totalDurationMs: retryWindowMs,
        initialIntervalMs: 1_000,
        backoffCoefficient: 2,
        maximumIntervalMs: 60_000,
      },
      executeFailure: ExecuteFailure.proceedTo(RecordRenderFailure),
    };
  }

  async execute(context: Context, input: RenderInput): Promise<StepDecision> {
    // Dex can hand out a queued retry after the retry window has elapsed.
    const remainingMs = context.firstAttemptAt.getTime() + retryWindowMs - Date.now();
    if (remainingMs <= 0) {
      return rendersFinished.endBranch(context, input.round, {
        index: input.index, status: "failed", photoId: input.photo.photo_id,
      });
    }
    const signal = AbortSignal.any([
      context.cancellationSignal,
      AbortSignal.timeout(Math.min(remainingMs, renderRequestTimeoutMs)),
    ]);
    const result = await this.service.render(input.orderNumber, input.photo, signal);
    return rendersFinished.endBranch(context, input.round, { index: input.index, status: "rendered", result });
  }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Report a photo whose render attempts were exhausted."
class RecordRenderFailure implements Step<RenderInput> {
  getStepType(): string {
    return "RecordRenderFailure";
  }

  execute(context: Context, input: RenderInput): StepDecision {
    return rendersFinished.endBranch(context, input.round, {
      index: input.index, status: "failed", photoId: input.photo.photo_id,
    });
  }
}

// dex:group group-id:pack group-label:"Pack"
// dex:explanation text:"Wait for every print, then finish the order with its packing summary."
class PackOrder implements Step<JoinRound> {
  readonly inputCodec = joinRoundCodec;

  getStepType(): string {
    return "PackOrder";
  }

  waitFor(_context: Context, round: JoinRound): Wait {
    return Wait.until(rendersFinished.forAllBranches(round));
  }

  execute(context: Context, round: JoinRound): StepDecision {
    const outcomes = [...rendersFinished.branchResults(context, round)].sort((a, b) => a.index - b.index);
    const results: RenderResult[] = [];
    const failedPhotoIds: string[] = [];
    for (const outcome of outcomes) {
      if (outcome.status === "rendered") {
        results.push(outcome.result);
      } else {
        failedPhotoIds.push(outcome.photoId);
      }
    }
    if (failedPhotoIds.length > 0) {
      orderState.set(context, { status: "failed", failed_photo_ids: failedPhotoIds });
      return forceFail(`Rendering exhausted for ${failedPhotoIds.length} print(s)`);
    }
    const summary: PackingSummary = { photo_count: results.length, results };
    orderState.set(context, { status: "ready", packing_summary: summary });
    return forceComplete(summary);
  }
}

export class PrintOrder implements Flow<Order> {
  private readonly dispatch = new DispatchPhotos();
  private readonly render: RenderPhoto;
  private readonly recordFailure = new RecordRenderFailure();
  private readonly pack = new PackOrder();

  constructor(service: RenderService) {
    this.render = new RenderPhoto(service);
  }

  getFlowType(): string {
    return "PrintOrder";
  }

  getSteps(): StepList<Order> {
    return StepList.startStep(this.dispatch).otherSteps(this.render, this.recordFailure, this.pack);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [orderState], channels: [rendersFinished] };
  }
}
