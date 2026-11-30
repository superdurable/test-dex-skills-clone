import { Attribute, ExecuteFailure, Join, StepList, StepMovement, Wait, deadEnd, goToMany, gracefulComplete, joinRoundCodec, jsonCodec, stringCodec, type AsyncContext, type Context, type Flow, type JoinRound, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface Photo { photoId: string; printSize: string; paperType: string }
export interface OrderInput { photos: Photo[] }
export interface RenderResult { position: number; photo: Photo; rendered: string }
export interface PackingSummary { photoCount: number; results: RenderResult[] }
interface Branch { photo: Photo; position: number; round: JoinRound }

export const status = new Attribute('status', stringCodec);
export const summary = new Attribute('packing-summary', jsonCodec<PackingSummary>());
const completed = new Join('rendered-photos', jsonCodec<RenderResult>());

// This is the stand-in for the render service. A real implementation must use
// the supplied stable key to deduplicate calls after an uncertain outcome.
async function renderPhoto(photo: Photo, _idempotencyKey: string, _signal: AbortSignal): Promise<string> {
  return `rendered:${photo.photoId}:${photo.printSize}:${photo.paperType}`;
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Start one independent render branch for each photo."
class DispatchPhotos implements Step<OrderInput> {
  getStepType(): string { return 'DispatchPhotos'; }
  execute(context: Context, input: OrderInput): StepDecision {
    if (!Array.isArray(input.photos) || input.photos.length < 1 || input.photos.length > 200 || input.photos.some(p => !p || typeof p.photoId !== 'string' || !p.photoId || typeof p.printSize !== 'string' || !p.printSize || typeof p.paperType !== 'string' || !p.paperType)) throw new Error('Invalid order');
    status.set(context, 'rendering');
    return goToMany(...completed.fork(context, input.photos.map((photo, position) => (round: JoinRound) => StepMovement.of(RenderPhoto, { photo, position, round })), round => StepMovement.of(PackOrder, round)));
  }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Render one photo and report its result to the join."
class RenderPhoto implements Step<Branch> {
  getStepType(): string { return 'RenderPhoto'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 600_000, heartbeatTimeoutMs: 600_000, executeRetry: { totalDurationMs: 3_600_000, initialIntervalMs: 1000, maximumIntervalMs: 60_000 }, executeFailure: ExecuteFailure.proceedTo(RenderExhausted) }; }
  async execute(context: AsyncContext, item: Branch): Promise<StepDecision> {
    const rendered = await renderPhoto(item.photo, `${context.flowId}:photo:${item.position}`, context.cancellationSignal);
    return completed.endBranch(context, item.round, { position: item.position, photo: item.photo, rendered });
  }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Leave the order pending when a photo exhausts its render retries."
class RenderExhausted implements Step<Branch> {
  getStepType(): string { return 'RenderExhausted'; }
  execute(_context: Context, _item: Branch): StepDecision { return deadEnd(); }
}

// dex:group group-id:pack group-label:"Pack"
// dex:explanation text:"Collect every render result and complete the packing summary."
class PackOrder implements Step<JoinRound> {
  readonly inputCodec = joinRoundCodec;
  getStepType(): string { return 'PackOrder'; }
  waitFor(_context: Context, round: JoinRound): Wait { return Wait.until(completed.forAllBranches(round)); }
  execute(context: Context, round: JoinRound): StepDecision {
    const results = [...completed.branchResults(context, round)].sort((a, b) => a.position - b.position);
    const packed = { photoCount: results.length, results };
    summary.set(context, packed);
    status.set(context, 'ready');
    return gracefulComplete(packed);
  }
}

export class PrintOrderFlow implements Flow<OrderInput> {
  private readonly dispatch = new DispatchPhotos();
  private readonly render = new RenderPhoto();
  private readonly exhausted = new RenderExhausted();
  private readonly pack = new PackOrder();
  getFlowType(): string { return 'PrintOrderFlow'; }
  getSteps(): StepList<OrderInput> { return StepList.startStep(this.dispatch).otherSteps(this.render, this.exhausted, this.pack); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [status, summary], channels: [completed] }; }
}
