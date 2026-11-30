import { Attribute, ExecuteFailure, Join, StepList, StepMovement, Wait, deadEnd, forceFail, goToMany, gracefulComplete, joinRoundCodec, jsonCodec, stringCodec, type AsyncContext, type Context, type Flow, type JoinRound, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface Photo { photoId: string; printSize: string; paperType: string }
export interface Order { photos: Photo[] }
export interface RenderResult { index: number; photo: Photo; result: string }
export interface PackingSummary { photoCount: number; photos: RenderResult[] }
interface RenderInput { index: number; photo: Photo; round: JoinRound }

export const status = new Attribute('order-status', stringCodec);
export const summary = new Attribute('packing-summary', jsonCodec<PackingSummary>());
const completed = new Join('rendered-photos', jsonCodec<RenderResult>());

// This local stand-in is deterministic and idempotent for the supplied key.
async function renderPhoto(photo: Photo, _idempotencyKey: string, _signal: AbortSignal): Promise<string> {
  return `rendered:${photo.photoId}:${photo.printSize}:${photo.paperType}`;
}

// dex:group group-id:render group-label:"Render photos"
// dex:explanation text:"Validate the order and start one independent render per photo."
class StartOrder implements Step<Order> {
  getStepType(): string { return 'StartOrder'; }
  execute(context: Context, order: Order): StepDecision {
    if (!order || !Array.isArray(order.photos) || order.photos.length < 1 || order.photos.length > 200 || order.photos.some(p => !p || [p.photoId, p.printSize, p.paperType].some(v => typeof v !== 'string' || !v.trim()))) {
      return forceFail('An order must contain 1 to 200 photos with nonempty photo ID, print size, and paper type.');
    }
    status.set(context, 'rendering');
    return goToMany(...completed.fork(context,
      order.photos.map((photo, index) => (round: JoinRound) => StepMovement.of(RenderPhoto, { index, photo, round })),
      round => StepMovement.of(PackOrder, round)));
  }
}

// dex:group group-id:render group-label:"Render photos"
// dex:explanation text:"Render one photo with its own retry policy and report its result once."
class RenderPhoto implements Step<RenderInput> {
  getStepType(): string { return 'RenderPhoto'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 15 * 60_000, heartbeatTimeoutMs: 15 * 60_000, executeRetry: { totalDurationMs: 60 * 60_000 }, executeFailure: ExecuteFailure.proceedTo(RenderExhausted) }; }
  async execute(context: AsyncContext, input: RenderInput): Promise<StepDecision> {
    const result = await renderPhoto(input.photo, `${context.flowId}:${context.flowStartedAt.toISOString()}:${input.index}`, context.cancellationSignal);
    return completed.endBranch(context, input.round, { index: input.index, photo: input.photo, result });
  }
}

// dex:group group-id:render group-label:"Render photos"
// dex:explanation text:"Leave an exhausted photo unresolved without stopping other render branches."
class RenderExhausted implements Step<RenderInput> {
  getStepType(): string { return 'RenderExhausted'; }
  execute(_context: Context, _input: RenderInput): StepDecision { return deadEnd(); }
}

// dex:group group-id:pack group-label:"Pack order"
// dex:explanation text:"Wait for every photo and save the packing summary before completing."
class PackOrder implements Step<JoinRound> {
  readonly inputCodec = joinRoundCodec;
  getStepType(): string { return 'PackOrder'; }
  waitFor(_context: Context, round: JoinRound): Wait { return Wait.until(completed.forAllBranches(round)); }
  execute(context: Context, round: JoinRound): StepDecision {
    const photos = [...completed.branchResults(context, round)].sort((a, b) => a.index - b.index);
    const packing: PackingSummary = { photoCount: photos.length, photos };
    summary.set(context, packing);
    status.set(context, 'ready');
    return gracefulComplete(packing);
  }
}

export class PhotoOrderFlow implements Flow<Order> {
  private readonly start = new StartOrder();
  private readonly render = new RenderPhoto();
  private readonly exhausted = new RenderExhausted();
  private readonly pack = new PackOrder();
  getFlowType(): string { return 'PhotoOrderFlow'; }
  getSteps(): StepList<Order> { return StepList.startStep(this.start).otherSteps(this.render, this.exhausted, this.pack); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [status, summary], channels: [completed] }; }
}
