import {
  Attribute, ExecuteFailure, Join, StepList, StepMovement, Wait, forceFail, goTo, goToMany,
  gracefulComplete, jsonCodec, joinRoundCodec, stringCodec,
  type Context, type AsyncContext, type Flow, type JoinRound, type PersistenceSchema, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";

export interface Photo {
  readonly photoId: string;
  readonly printSize: string;
  readonly paperType: string;
}
export interface PrintOrder {
  readonly orderNumber: string;
  readonly photos: readonly Photo[];
}
export interface PhotoResult {
  readonly photoId: string;
  readonly ok: boolean;
  readonly renderedFile?: string;
  readonly error?: string;
}
export interface PackingSummary {
  readonly orderNumber: string;
  readonly photoCount: number;
  readonly renders: readonly PhotoResult[];
}
export type OrderStatus = "rendering" | "ready" | "failed";

interface BranchInput {
  readonly orderNumber: string;
  readonly index: number;
  readonly photo: Photo;
  readonly round: JoinRound;
}

export const orderCodec = jsonCodec<PrintOrder>({
  typeName: "PrintOrder",
  decode: (value) => {
    const o = value as PrintOrder;
    if (!o || typeof o.orderNumber !== "string" || !o.orderNumber) throw new TypeError("orderNumber required");
    if (!Array.isArray(o.photos) || o.photos.length < 1 || o.photos.length > 200) {
      throw new TypeError("an order has 1 to 200 photos");
    }
    for (const p of o.photos) {
      if (typeof p?.photoId !== "string" || typeof p.printSize !== "string" || typeof p.paperType !== "string") {
        throw new TypeError("invalid photo");
      }
    }
    return o;
  },
});
const branchCodec = jsonCodec<BranchInput>({ typeName: "BranchInput" });
const photoResultCodec = jsonCodec<PhotoResult & { index: number }>({ typeName: "PhotoResult" });
const summaryCodec = jsonCodec<PackingSummary>({ typeName: "PackingSummary" });

export const orderStatus = new Attribute("order-status", stringCodec);
export const packingSummary = new Attribute("packing-summary", summaryCodec);
const renderDone = new Join("photo-render-done", photoResultCodec);

export interface RenderClient {
  render(photo: Photo, orderNumber: string, signal: AbortSignal): Promise<string>;
}

export class HttpRenderClient implements RenderClient {
  constructor(private readonly baseUrl: string) {}
  async render(photo: Photo, orderNumber: string, signal: AbortSignal): Promise<string> {
    const res = await fetch(`${this.baseUrl}/render/photos`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        order_number: orderNumber, photo_id: photo.photoId,
        print_size: photo.printSize, paper_type: photo.paperType,
      }),
      // One render call answers within 5 minutes.
      signal: AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]),
    });
    if (!res.ok) throw new Error(`render failed: HTTP ${res.status}`);
    const body = (await res.json()) as { rendered_file?: string };
    if (typeof body.rendered_file !== "string") throw new Error("render response lacks rendered_file");
    return body.rendered_file;
  }
}

// dex:group group-id:split group-label:"Start rendering"
// dex:explanation text:"Starts one render Step per photo, all at the same time, and one Step that waits for all of them."
class StartRenders implements Step<PrintOrder> {
  public readonly inputCodec = orderCodec;
  public getStepType(): string { return "StartRenders"; }
  public execute(context: Context, order: PrintOrder): StepDecision {
    orderStatus.set(context, "rendering");
    return goToMany(
      ...renderDone.fork(
        context,
        order.photos.map((photo, index) => (round: JoinRound) =>
          StepMovement.of(RenderPhoto, { orderNumber: order.orderNumber, index, photo, round } satisfies BranchInput)),
        (round) => StepMovement.of(AwaitRenders, { order, round }),
      ),
    );
  }
}

// dex:group group-id:render group-label:"Render photo"
// dex:explanation text:"Renders one photo, retrying only this photo for up to an hour, and reports its result once."
class RenderPhoto implements Step<BranchInput> {
  public readonly inputCodec = branchCodec;
  constructor(private readonly renderer: () => RenderClient) {}
  public getStepType(): string { return "RenderPhoto"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 6 * 60_000,
      heartbeatTimeoutMs: 6 * 60_000,
      executeRetry: { totalDurationMs: 60 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(PhotoRenderFailed),
    };
  }
  public async execute(context: AsyncContext, input: BranchInput): Promise<StepDecision> {
    const file = await this.renderer().render(input.photo, input.orderNumber, context.cancellationSignal);
    return renderDone.endBranch(context, input.round, { index: input.index, photoId: input.photo.photoId, ok: true, renderedFile: file });
  }
}

// dex:group group-id:render group-label:"Render photo"
// dex:explanation text:"Reports a photo whose render ran out of retries, so the other photos are not held up."
class PhotoRenderFailed implements Step<BranchInput> {
  public readonly inputCodec = branchCodec;
  public getStepType(): string { return "PhotoRenderFailed"; }
  public execute(context: Context, input: BranchInput): StepDecision {
    return renderDone.endBranch(context, input.round, {
      index: input.index, photoId: input.photo.photoId, ok: false,
      error: context.recoveryError?.detail ?? "render failed",
    });
  }
}

interface AwaitInput { readonly order: PrintOrder; readonly round: JoinRound }
const awaitCodec = jsonCodec<AwaitInput>({ typeName: "AwaitInput" });

// dex:group group-id:pack group-label:"Pack order"
// dex:explanation text:"Waits until every photo has reported, then builds the packing summary and finishes the order."
class AwaitRenders implements Step<AwaitInput> {
  public readonly inputCodec = awaitCodec;
  public getStepType(): string { return "AwaitRenders"; }
  public waitFor(_context: Context, input: AwaitInput): Wait {
    return Wait.until(renderDone.forAllBranches(input.round));
  }
  public execute(context: Context, input: AwaitInput): StepDecision {
    const byIndex = new Map<number, PhotoResult>();
    for (const { index, ...result } of renderDone.branchResults(context, input.round)) {
      if (!byIndex.has(index)) byIndex.set(index, result);
    }
    const renders = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
    const failed = renders.filter((r) => !r.ok);
    if (failed.length > 0 || renders.length !== input.order.photos.length) {
      orderStatus.set(context, "failed");
      return forceFail(`photos not rendered: ${failed.map((f) => f.photoId).join(", ")}`);
    }
    const summary: PackingSummary = {
      orderNumber: input.order.orderNumber, photoCount: renders.length, renders,
    };
    packingSummary.set(context, summary);
    orderStatus.set(context, "ready");
    return gracefulComplete(summary);
  }
}

export class PrintOrderFlow implements Flow<PrintOrder> {
  private readonly startRenders = new StartRenders();
  private readonly renderPhoto: RenderPhoto;
  private readonly photoRenderFailed = new PhotoRenderFailed();
  private readonly awaitRenders = new AwaitRenders();
  constructor(renderer: () => RenderClient) { this.renderPhoto = new RenderPhoto(renderer); }
  public getFlowType(): string { return "PrintOrderFlow"; }
  public getSteps(): StepList<PrintOrder> {
    return StepList.startStep(this.startRenders).otherSteps(this.renderPhoto, this.photoRenderFailed, this.awaitRenders);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [orderStatus, packingSummary], channels: [renderDone] };
  }
}
