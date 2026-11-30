/** PrintOrderFlow: render every photo of an order at the same time, then pack the order. */

import {
  Join,
  StepList,
  StepMovement,
  Wait,
  goToMany,
  gracefulComplete,
  jsonCodec,
  joinRoundCodec,
  type Context,
  type Flow,
  type JoinRound,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { FakeRenderService, Photo, RenderResult } from "./render-service.js";

export interface PrintOrder {
  readonly orderNumber: string;
  readonly photos: readonly Photo[];
}

export interface PhotoRenderJob {
  readonly orderNumber: string;
  readonly photo: Photo;
  readonly round: JoinRound;
}

export interface PackingSummary {
  readonly photoCount: number;
  readonly results: readonly RenderResult[];
}

const photosRendered = new Join("photos-rendered", jsonCodec<RenderResult>());

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Start one render per photo and the packing Step in one decision."
class StartRendering implements Step<PrintOrder> {
  public getStepType(): string {
    return "StartRendering";
  }

  public execute(context: Context, order: PrintOrder): StepDecision {
    return goToMany(
      ...photosRendered.fork(
        context,
        order.photos.map((photo) => (round: JoinRound) =>
          StepMovement.of(RenderPhoto, { orderNumber: order.orderNumber, photo, round }),
        ),
        (round) => StepMovement.of(PackOrder, round),
      ),
    );
  }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Render one photo and report its result once."
class RenderPhoto implements Step<PhotoRenderJob> {
  public constructor(private readonly renderer: FakeRenderService) {}

  public getStepType(): string {
    return "RenderPhoto";
  }

  public getStepOptions(): StepOptions {
    // A failed render retries only this photo, for up to an hour.
    // A render can run silently for minutes, so the attempt budget covers it.
    return {
      executeMethodTimeoutMs: 10 * 60_000,
      heartbeatTimeoutMs: 10 * 60_000,
      executeRetry: {
        initialIntervalMs: 10_000,
        backoffCoefficient: 2,
        maximumIntervalMs: 5 * 60_000,
        totalDurationMs: 60 * 60_000,
      },
    };
  }

  public execute(context: Context, job: PhotoRenderJob): StepDecision {
    const result = this.renderer.render(job.orderNumber, job.photo);
    return photosRendered.endBranch(context, job.round, result);
  }
}

// dex:group group-id:pack group-label:"Pack"
// dex:explanation text:"Wait for every photo, then finish the order with the packing summary."
class PackOrder implements Step<JoinRound> {
  public readonly inputCodec = joinRoundCodec;

  public getStepType(): string {
    return "PackOrder";
  }

  public waitFor(_context: Context, round: JoinRound): Wait {
    return Wait.until(photosRendered.forAllBranches(round));
  }

  public execute(context: Context, round: JoinRound): StepDecision {
    const results = photosRendered.branchResults(context, round);
    return gracefulComplete({ photoCount: results.length, results } satisfies PackingSummary);
  }
}

export class PrintOrderFlow implements Flow<PrintOrder> {
  private readonly startRendering = new StartRendering();
  private readonly renderPhoto: RenderPhoto;
  private readonly packOrder = new PackOrder();

  public constructor(renderer: FakeRenderService) {
    this.renderPhoto = new RenderPhoto(renderer);
  }

  public getFlowType(): string {
    return "PrintOrderFlow";
  }

  public getSteps() {
    return StepList.startStep(this.startRendering).otherSteps(this.renderPhoto, this.packOrder);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { channels: [photosRendered] };
  }
}
