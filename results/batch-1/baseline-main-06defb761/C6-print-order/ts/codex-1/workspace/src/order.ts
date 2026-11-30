import { Attribute, Join, StepList, StepMovement, Wait, goToMany, gracefulComplete, joinRoundCodec, jsonCodec, type AsyncContext, type Context, type Flow, type JoinRound, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface Photo { photoId: string; printSize: string; paperType: string }
export interface Order { photos: Photo[] }
export interface RenderResult { index: number; photo: Photo; result: string }
export interface PackingSummary { photoCount: number; photos: RenderResult[] }
export type Renderer = (photo: Photo, idempotencyKey: string, signal: AbortSignal) => Promise<string>;
export const fixedRenderer: Renderer = async (photo) => `rendered:${photo.photoId}:${photo.printSize}:${photo.paperType}`;
export function validateOrder(value: unknown): Order {
  if (!value || typeof value !== 'object' || !Array.isArray((value as Order).photos)) throw new TypeError('photos must be an array');
  const photos = (value as Order).photos;
  if (photos.length < 1 || photos.length > 200) throw new RangeError('an order must have 1 to 200 photos');
  for (const p of photos) if (!p || typeof p.photoId !== 'string' || !p.photoId.trim() || typeof p.printSize !== 'string' || !p.printSize.trim() || typeof p.paperType !== 'string' || !p.paperType.trim()) throw new TypeError('each photo requires a photoId, printSize and paperType');
  return { photos: photos.map(({photoId, printSize, paperType}) => ({photoId, printSize, paperType})) };
}
const orderCodec = jsonCodec<Order>({typeName: 'PrintOrder', decode: validateOrder});
const resultCodec = jsonCodec<RenderResult>();
export const summary = new Attribute('packing-summary', jsonCodec<PackingSummary>());
const completed = new Join('rendered-photos', resultCodec);
interface Branch { photo: Photo; index: number; round: JoinRound }

// dex:group group-id:render group-label:"Render photos"
// dex:explanation text:"Schedule one independent render per photo and a join."
class StartOrder implements Step<Order> {
  readonly inputCodec = orderCodec;
  getStepType() { return 'StartOrder'; }
  execute(context: Context, order: Order): StepDecision {
    return goToMany(...completed.fork(context, order.photos.map((photo, index) => (round) => StepMovement.of(RenderPhoto, {photo, index, round})), (round) => StepMovement.of(PackOrder, round)));
  }
}
// dex:group group-id:render group-label:"Render photos"
// dex:explanation text:"Render a single photo with its own retry policy."
class RenderPhoto implements Step<Branch> {
  constructor(private readonly render: Renderer) {}
  getStepType() { return 'RenderPhoto'; }
  getStepOptions(): StepOptions { return {executeMethodTimeoutMs: 600_000, heartbeatTimeoutMs: 600_000, executeRetry: {totalDurationMs: 3_600_000, initialIntervalMs: 5_000, maximumIntervalMs: 60_000}, executeDurability: 'sync'}; }
  async execute(context: AsyncContext, branch: Branch): Promise<StepDecision> {
    const key = `${context.flowId}:${context.flowStartedAt.toISOString()}:photo:${branch.index}`;
    const result = await this.render(branch.photo, key, context.cancellationSignal);
    return completed.endBranch(context, branch.round, {index: branch.index, photo: branch.photo, result});
  }
}
// dex:group group-id:packing group-label:"Pack order"
// dex:explanation text:"Wait for every render and store the complete packing summary."
class PackOrder implements Step<JoinRound> {
  readonly inputCodec = joinRoundCodec;
  getStepType() { return 'PackOrder'; }
  waitFor(_context: Context, round: JoinRound): Wait { return Wait.until(completed.forAllBranches(round)); }
  execute(context: Context, round: JoinRound): StepDecision {
    const photos = [...completed.branchResults(context, round)].sort((a,b) => a.index - b.index);
    const packingSummary = {photoCount: photos.length, photos};
    summary.set(context, packingSummary);
    return gracefulComplete(packingSummary);
  }
}
export class PrintOrderFlow implements Flow<Order> {
  private readonly start = new StartOrder();
  private readonly render: RenderPhoto;
  private readonly pack = new PackOrder();
  constructor(renderer: Renderer = fixedRenderer) { this.render = new RenderPhoto(renderer); }
  getFlowType() { return 'PrintOrderFlow'; }
  getSteps(): StepList<Order> { return StepList.startStep(this.start).otherSteps(this.render, this.pack); }
  getPersistenceSchema(): PersistenceSchema { return {attributes: [summary], channels: [completed]}; }
}
