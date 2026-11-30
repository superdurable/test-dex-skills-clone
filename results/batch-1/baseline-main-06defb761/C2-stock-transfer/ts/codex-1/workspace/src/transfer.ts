import { Attribute, ExecuteFailure, StepList, forceComplete, goTo, jsonCodec, stringCodec, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface Transfer { source: string; destination: string; product: string; quantity: number; note?: string }
export type Stage = 'dispatch' | 'remove' | 'arrival' | 'add';
export interface Warehouse {
  available(input: Transfer, signal: AbortSignal): Promise<number>;
  apply(stage: Stage, input: Transfer, reference: string, signal: AbortSignal): Promise<void>;
  reverse(stage: Stage, input: Transfer, reference: string, signal: AbortSignal): Promise<void>;
}
export const status = new Attribute('transfer-status', stringCodec);
export const recovery = new Attribute('transfer-recovery', stringCodec);
const transferCodec = jsonCodec<Transfer>({typeName:'Transfer', decode(value) {
  if (!value || typeof value !== 'object') throw new TypeError('invalid transfer');
  const x = value as Transfer;
  if (typeof x.source !== 'string' || !x.source.trim() || typeof x.destination !== 'string' || !x.destination.trim() || x.source === x.destination || typeof x.product !== 'string' || !x.product.trim() || !Number.isSafeInteger(x.quantity) || x.quantity <= 0 || (x.note !== undefined && typeof x.note !== 'string')) throw new TypeError('invalid transfer');
  return x;
}});
const stages: Stage[] = ['dispatch','remove','arrival','add'];
const ref = (flowId: string, stage: Stage, action: 'apply'|'reverse') => JSON.stringify([flowId, stage, action]);
const retry = (duration: number): StepOptions => ({executeDurability:'sync', executeMethodTimeoutMs: 10_000, executeRetry:{totalDurationMs:duration, initialIntervalMs:1000, maximumIntervalMs:30_000}});

class CheckStock implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly warehouse: Warehouse) {}
  getStepType() { return 'CheckStock'; }
  getStepOptions(): StepOptions { return {...retry(3_600_000), executeFailure: ExecuteFailure.proceedTo(CheckFailed)}; }
  async execute(ctx: Context, input: Transfer): Promise<StepDecision> {
    const count = await this.warehouse.available(input, ctx.cancellationSignal);
    if (count < input.quantity) { status.set(ctx,'refused'); return forceComplete('refused'); }
    return goTo(Dispatch, input);
  }
}
class CheckFailed implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  getStepType() { return 'CheckFailed'; }
  execute(ctx: Context): StepDecision { status.set(ctx,'failed'); return forceComplete('failed'); }
}
class Dispatch implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly warehouse: Warehouse) {}
  getStepType() { return 'Dispatch'; }
  getStepOptions(): StepOptions { return {...retry(3_600_000), executeFailure: ExecuteFailure.proceedTo(UndoDispatch)}; }
  async execute(ctx: Context, input: Transfer): Promise<StepDecision> { await this.warehouse.apply('dispatch',input,ref(ctx.flowId,'dispatch','apply'),ctx.cancellationSignal); return goTo(Remove,input); }
}
class Remove implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly warehouse: Warehouse) {}
  getStepType() { return 'Remove'; }
  getStepOptions(): StepOptions { return {...retry(3_600_000), executeFailure: ExecuteFailure.proceedTo(UndoRemove)}; }
  async execute(ctx: Context, input: Transfer): Promise<StepDecision> { await this.warehouse.apply('remove',input,ref(ctx.flowId,'remove','apply'),ctx.cancellationSignal); return goTo(Arrival,input); }
}
class Arrival implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly warehouse: Warehouse) {}
  getStepType() { return 'Arrival'; }
  getStepOptions(): StepOptions { return {...retry(3_600_000), executeFailure: ExecuteFailure.proceedTo(UndoArrival)}; }
  async execute(ctx: Context, input: Transfer): Promise<StepDecision> { await this.warehouse.apply('arrival',input,ref(ctx.flowId,'arrival','apply'),ctx.cancellationSignal); return goTo(Add,input); }
}
class Add implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly warehouse: Warehouse) {}
  getStepType() { return 'Add'; }
  getStepOptions(): StepOptions { return {...retry(3_600_000), executeFailure: ExecuteFailure.proceedTo(UndoAdd)}; }
  async execute(ctx: Context, input: Transfer): Promise<StepDecision> { await this.warehouse.apply('add',input,ref(ctx.flowId,'add','apply'),ctx.cancellationSignal); status.set(ctx,'completed'); return forceComplete('completed'); }
}
// Recovery first resolves the uncertain last operation by retrying its original
// reference, then reverses it and every committed predecessor in reverse order.
abstract class Undo implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  abstract readonly last: Stage;
  constructor(protected readonly warehouse: Warehouse) {}
  abstract getStepType(): string;
  getStepOptions(): StepOptions { return {...retry(86_400_000), executeFailure:ExecuteFailure.proceedTo(UndoFailed)}; }
  async execute(ctx: Context, input: Transfer): Promise<StepDecision> {
    await this.warehouse.apply(this.last,input,ref(ctx.flowId,this.last,'apply'),ctx.cancellationSignal);
    for (let i = stages.indexOf(this.last); i >= 0; i--) {
      const stage = stages[i];
      await this.warehouse.reverse(stage,input,ref(ctx.flowId,stage,'reverse'),ctx.cancellationSignal);
    }
    status.set(ctx,'failed'); recovery.set(ctx,'restored'); return forceComplete('failed');
  }
}
class UndoDispatch extends Undo { readonly last = 'dispatch' as const; getStepType(){return 'UndoDispatch';} }
class UndoRemove extends Undo { readonly last = 'remove' as const; getStepType(){return 'UndoRemove';} }
class UndoArrival extends Undo { readonly last = 'arrival' as const; getStepType(){return 'UndoArrival';} }
class UndoAdd extends Undo { readonly last = 'add' as const; getStepType(){return 'UndoAdd';} }
class UndoFailed implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  getStepType(){return 'UndoFailed';}
  execute(ctx: Context): StepDecision { status.set(ctx,'failed'); recovery.set(ctx,'unresolved'); return forceComplete('reversal-unresolved'); }
}
export class TransferFlow implements Flow<Transfer> {
  private readonly check: CheckStock; private readonly others: Step<Transfer>[];
  constructor(warehouse: Warehouse) { this.check = new CheckStock(warehouse); this.others = [new CheckFailed(),new Dispatch(warehouse),new Remove(warehouse),new Arrival(warehouse),new Add(warehouse),new UndoDispatch(warehouse),new UndoRemove(warehouse),new UndoArrival(warehouse),new UndoAdd(warehouse),new UndoFailed()]; }
  getFlowType(){return 'WarehouseTransfer';}
  getSteps(){return StepList.startStep(this.check).otherSteps(...this.others);}
  getPersistenceSchema(): PersistenceSchema {return {attributes:[status, recovery]};}
}
