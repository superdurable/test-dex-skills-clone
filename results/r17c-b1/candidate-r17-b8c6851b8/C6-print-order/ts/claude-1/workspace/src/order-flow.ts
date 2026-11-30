import {
  Attribute, ExecuteFailure, Join, Wait, StepList, StepMovement, goToMany, gracefulComplete,
  jsonCodec, joinRoundCodec, stringCodec,
  type AsyncContext, type Context, type Flow, type JoinRound, type PersistenceSchema,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";

export interface Photo { readonly photoId: string; readonly printSize: string; readonly paperType: string }
export interface PrintOrder { readonly orderNumber: string; readonly photos: readonly Photo[] }
export interface RenderResult {
  readonly photoId: string;
  readonly status: "rendered" | "failed";
  readonly renderedFile?: string;
  readonly error?: string;
}
export interface PackingSummary { readonly photoCount: number; readonly renders: readonly RenderResult[] }
export type OrderStatus = "rendering" | "ready" | "failed";

interface RenderInput { readonly orderNumber: string; readonly photo: Photo; readonly round: JoinRound }

const orderCodec = jsonCodec<PrintOrder>({
  typeName: "PrintOrder",
  decode: (v) => {
    const o = v as PrintOrder;
    if (typeof o?.orderNumber !== "string" || !Array.isArray(o.photos) || o.photos.length < 1 || o.photos.length > 200) {
      throw new TypeError("order needs an orderNumber and 1-200 photos");
    }
    const ids = new Set<string>();
    for (const p of o.photos) {
      if (typeof p.photoId !== "string" || typeof p.printSize !== "string" || typeof p.paperType !== "string") {
        throw new TypeError("invalid photo");
      }
      if (ids.has(p.photoId)) throw new TypeError(`duplicate photoId ${p.photoId}`);
      ids.add(p.photoId);
    }
    return o;
  },
});
const renderInputCodec = jsonCodec<RenderInput>({ typeName: "RenderInput", decode: (v) => v as RenderInput });
const resultCodec = jsonCodec<RenderResult>({ typeName: "RenderResult", decode: (v) => v as RenderResult });
const summaryCodec = jsonCodec<PackingSummary>({ typeName: "PackingSummary", decode: (v) => v as PackingSummary });

export const orderStatus = new Attribute("order-status", stringCodec);
export const packingSummary = new Attribute("packing-summary", summaryCodec);
const renderDone = new Join("render-done", resultCodec);

const RENDER_CALL_TIMEOUT_MS = 5 * 60_000 + 30_000; // service answers within 5 minutes

class StartRendering implements Step<PrintOrder> {
  public readonly inputCodec = orderCodec;
  public getStepType(): string { return "StartRendering"; }
  public execute(context: Context, order: PrintOrder): StepDecision {
    orderStatus.set(context, "rendering");
    // One independent Step per photo: parallel, separate retries, no re-render of siblings.
    return goToMany(
      ...renderDone.fork(
        context,
        order.photos.map((photo) => (round: JoinRound) =>
          StepMovement.of(RenderPhoto, { orderNumber: order.orderNumber, photo, round } satisfies RenderInput)),
        (round) => StepMovement.of(AwaitRenders, round),
      ),
    );
  }
}

class RenderPhoto implements Step<RenderInput> {
  public readonly inputCodec = renderInputCodec;
  public getStepType(): string { return "RenderPhoto"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: RENDER_CALL_TIMEOUT_MS + 30_000,
      heartbeatTimeoutMs: RENDER_CALL_TIMEOUT_MS + 30_000,
      executeRetry: { totalDurationMs: 60 * 60_000 }, // keep trying for up to an hour
      executeFailure: ExecuteFailure.proceedTo(RecordRenderFailure),
    };
  }
  public async execute(context: AsyncContext, input: RenderInput): Promise<StepDecision> {
    const base = process.env.DEX_TEST_SERVICES_URL;
    if (!base) throw new Error("DEX_TEST_SERVICES_URL is not set");
    const response = await fetch(`${base}/render/photos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        order_number: input.orderNumber,
        photo_id: input.photo.photoId,
        print_size: input.photo.printSize,
        paper_type: input.photo.paperType,
      }),
      signal: AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(RENDER_CALL_TIMEOUT_MS)]),
    });
    if (!response.ok) throw new Error(`render ${input.photo.photoId} failed: HTTP ${response.status}`);
    const body = (await response.json()) as { photo_id: string; rendered_file: string };
    return renderDone.endBranch(context, input.round, {
      photoId: input.photo.photoId,
      status: "rendered",
      renderedFile: body.rendered_file,
    });
  }
}

// Retries exhausted: report a failed result so the join still fires.
class RecordRenderFailure implements Step<RenderInput> {
  public readonly inputCodec = renderInputCodec;
  public getStepType(): string { return "RecordRenderFailure"; }
  public execute(context: Context, input: RenderInput): StepDecision {
    return renderDone.endBranch(context, input.round, {
      photoId: input.photo.photoId,
      status: "failed",
      error: context.recoveryError?.detail ?? "render failed",
    });
  }
}

class AwaitRenders implements Step<JoinRound> {
  public readonly inputCodec = joinRoundCodec;
  public getStepType(): string { return "AwaitRenders"; }
  public waitFor(_context: Context, round: JoinRound): Wait {
    return Wait.until(renderDone.forAllBranches(round));
  }
  public execute(context: Context, round: JoinRound): StepDecision {
    const renders = renderDone.branchResults(context, round);
    const summary: PackingSummary = { photoCount: renders.length, renders };
    const allRendered = renders.every((r) => r.status === "rendered");
    packingSummary.set(context, summary);
    orderStatus.set(context, allRendered ? "ready" : "failed");
    return gracefulComplete(summary);
  }
}

export class PrintOrderFlow implements Flow<PrintOrder> {
  private readonly start = new StartRendering();
  private readonly render = new RenderPhoto();
  private readonly recordFailure = new RecordRenderFailure();
  private readonly await = new AwaitRenders();
  public getFlowType(): string { return "PrintOrderFlow"; }
  public getSteps(): StepList<PrintOrder> {
    return StepList.startStep(this.start).otherSteps(this.render, this.recordFailure, this.await);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [orderStatus, packingSummary], channels: [renderDone] };
  }
}
