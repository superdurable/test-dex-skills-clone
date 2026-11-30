import {
  Attribute, ExecuteFailure, Join, StepList, StepMovement, Wait,
  forceFail, gracefulComplete, goToMany, jsonCodec, stringCodec,
  type AsyncContext, type Context, type Flow, type JoinRound, type PersistenceSchema,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";

export interface PhotoSpec {
  readonly photoId: string;
  readonly printSize: string;
  readonly paperType: string;
}
export interface PrintOrder {
  readonly orderNumber: string;
  readonly photos: readonly PhotoSpec[];
}
export interface PhotoRenderResult {
  readonly index: number; // position in the order, keeps duplicate photo IDs apart
  readonly photoId: string;
  readonly ok: boolean;
  readonly renderedFile?: string;
  readonly error?: string;
}
export interface PackingSummary {
  readonly orderNumber: string;
  readonly photoCount: number;
  readonly results: readonly PhotoRenderResult[];
}
export type OrderStatus = "rendering" | "ready" | "failed";

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || v === "") throw new TypeError(`invalid ${name}`);
  return v;
};
export function parseOrder(value: unknown): PrintOrder {
  const o = value as Partial<PrintOrder>;
  const orderNumber = str(o?.orderNumber, "orderNumber");
  if (!Array.isArray(o.photos) || o.photos.length < 1 || o.photos.length > 200) {
    throw new TypeError("an order has 1 to 200 photos");
  }
  const photos = o.photos.map((p: Partial<PhotoSpec>) => ({
    photoId: str(p?.photoId, "photoId"),
    printSize: str(p?.printSize, "printSize"),
    paperType: str(p?.paperType, "paperType"),
  }));
  return { orderNumber, photos };
}

const orderCodec = jsonCodec<PrintOrder>({ typeName: "PrintOrder", decode: parseOrder });
const resultCodec = jsonCodec<PhotoRenderResult>({
  typeName: "PhotoRenderResult",
  decode: (v) => v as PhotoRenderResult,
});
interface PhotoJob {
  readonly orderNumber: string;
  readonly index: number;
  readonly photo: PhotoSpec;
  readonly round: JoinRound;
}
const photoJobCodec = jsonCodec<PhotoJob>({ typeName: "PhotoJob", decode: (v) => v as PhotoJob });

export const orderStatus = new Attribute("order-status", stringCodec);
export const packingSummary = new Attribute("packing-summary", jsonCodec<PackingSummary>());
const photoDone = new Join("photo-render-done", resultCodec);

const RENDER_CALL_TIMEOUT_MS = 5 * 60_000;
const RETRY_TOTAL_MS = 60 * 60_000;

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Starts one parallel render Step per photo plus the Step that waits for all of them."
class StartRendering implements Step<PrintOrder> {
  public readonly inputCodec = orderCodec;
  public getStepType(): string { return "StartRendering"; }
  public execute(context: Context, order: PrintOrder): StepDecision {
    orderStatus.set(context, "rendering");
    return goToMany(
      ...photoDone.fork(
        context,
        order.photos.map((photo, index) => (round: JoinRound) =>
          StepMovement.of(RenderPhoto, { orderNumber: order.orderNumber, index, photo, round })),
        (round) => StepMovement.of(PackOrder, { order, round }),
      ),
    );
  }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Renders one photo through the render service, retrying for up to an hour without touching other photos."
class RenderPhoto implements Step<PhotoJob> {
  public readonly inputCodec = photoJobCodec;
  public constructor(private readonly renderUrl: () => string) {}
  public getStepType(): string { return "RenderPhoto"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: RENDER_CALL_TIMEOUT_MS + 30_000,
      heartbeatTimeoutMs: RENDER_CALL_TIMEOUT_MS + 30_000,
      executeRetry: { totalDurationMs: RETRY_TOTAL_MS },
      executeFailure: ExecuteFailure.proceedTo(RecordRenderFailure),
    };
  }
  public async execute(context: AsyncContext, job: PhotoJob): Promise<StepDecision> {
    const response = await fetch(`${this.renderUrl()}/render/photos`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        order_number: job.orderNumber,
        photo_id: job.photo.photoId,
        print_size: job.photo.printSize,
        paper_type: job.photo.paperType,
      }),
      signal: AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(RENDER_CALL_TIMEOUT_MS)]),
    });
    if (!response.ok) throw new Error(`render service answered ${response.status}`);
    const body = (await response.json()) as { photo_id?: string; rendered_file?: string };
    if (typeof body.rendered_file !== "string") throw new Error("render answer has no rendered_file");
    return photoDone.endBranch(context, job.round, {
      index: job.index, photoId: job.photo.photoId, ok: true, renderedFile: body.rendered_file,
    });
  }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Reports a photo whose render retries ran out, so the order's join still completes."
class RecordRenderFailure implements Step<PhotoJob> {
  public readonly inputCodec = photoJobCodec;
  public getStepType(): string { return "RecordRenderFailure"; }
  public execute(context: Context, job: PhotoJob): StepDecision {
    return photoDone.endBranch(context, job.round, {
      index: job.index, photoId: job.photo.photoId, ok: false,
      error: context.recoveryError?.detail ?? "render failed",
    });
  }
}

interface PackInput { readonly order: PrintOrder; readonly round: JoinRound }
const packInputCodec = jsonCodec<PackInput>({ typeName: "PackInput", decode: (v) => v as PackInput });

// dex:group group-id:pack group-label:"Pack"
// dex:explanation text:"Waits for every photo, then builds the packing summary and finishes the order."
class PackOrder implements Step<PackInput> {
  public readonly inputCodec = packInputCodec;
  public getStepType(): string { return "PackOrder"; }
  public waitFor(_context: Context, input: PackInput): Wait {
    return Wait.until(photoDone.forAllBranches(input.round));
  }
  public execute(context: Context, input: PackInput): StepDecision {
    // One result per branch; sort by index so each photo appears exactly once, in order.
    const results = [...photoDone.branchResults(context, input.round)].sort((a, b) => a.index - b.index);
    const failed = results.filter((r) => !r.ok);
    if (failed.length > 0) {
      orderStatus.set(context, "failed");
      return forceFail(`photos not rendered: ${failed.map((r) => r.photoId).join(", ")}`);
    }
    const summary: PackingSummary = {
      orderNumber: input.order.orderNumber, photoCount: results.length, results,
    };
    packingSummary.set(context, summary);
    orderStatus.set(context, "ready");
    return gracefulComplete(summary);
  }
}

export class OrderFlow implements Flow<PrintOrder> {
  private readonly startRendering = new StartRendering();
  private readonly renderPhoto: RenderPhoto;
  private readonly recordRenderFailure = new RecordRenderFailure();
  private readonly packOrder = new PackOrder();
  public constructor(renderServiceUrl: string) {
    this.renderPhoto = new RenderPhoto(() => renderServiceUrl);
  }
  public getFlowType(): string { return "PrintOrderFlow"; }
  public getSteps(): StepList<PrintOrder> {
    return StepList.startStep(this.startRendering).otherSteps(
      this.renderPhoto, this.recordRenderFailure, this.packOrder);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [orderStatus, packingSummary], channels: [photoDone] };
  }
}
