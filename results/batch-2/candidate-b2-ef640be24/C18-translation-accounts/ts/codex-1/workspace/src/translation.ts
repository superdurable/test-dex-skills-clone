import { Attribute, Channel, ExecuteFailure, StepList, Wait, declareRPCMethod, goTo, gracefulComplete, jsonCodec, stringCodec, type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface Translation { translationNumber: string; customerId: string; document: string; account: number }
const translationCodec = jsonCodec<Translation>({ typeName: 'Translation', decode(value) {
  const v = value as Translation;
  if (!v || typeof v.translationNumber !== 'string' || typeof v.customerId !== 'string' || typeof v.document !== 'string' || !Number.isInteger(v.account) || v.account < 0 || v.account > 3) throw new TypeError('Invalid translation');
  return v;
}});
export const translationStatus = new Attribute('translation-status', stringCodec);
const retryRequests = new Channel('retry-requests', stringCodec);

// Fixed-result stand-in. A real implementation must use the translation number
// as an idempotency key and reconcile an uncertain response before repeating it.
async function translateWithVendor(_request: Translation, _idempotencyKey: string, _signal: AbortSignal): Promise<string> { return 'translated'; }

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Calls the vendor and records the completed translation."
class Translate implements Step<Translation> {
  readonly inputCodec = translationCodec;
  getStepType(): string { return 'Translate'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 3 }, executeFailure: ExecuteFailure.proceedTo(AwaitRetry) }; }
  async execute(ctx: AsyncContext, request: Translation): Promise<StepDecision> {
    const result = await translateWithVendor(request, request.translationNumber, ctx.cancellationSignal);
    translationStatus.set(ctx, result);
    return gracefulComplete(result);
  }
}
// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Waits for an operator to retry a failed translation."
class AwaitRetry implements Step<Translation> {
  readonly inputCodec = translationCodec;
  getStepType(): string { return 'AwaitRetry'; }
  waitFor(): Wait { return Wait.until(retryRequests.forOne()); }
  execute(_ctx: Context, request: Translation): StepDecision { return goTo(Translate, request); }
}
export class TranslationFlow implements Flow<Translation> {
  private readonly translate = new Translate();
  private readonly awaitRetry = new AwaitRetry();
  getFlowType(): string { return 'TranslationFlow'; }
  getSteps(): StepList<Translation> { return StepList.startStep(this.translate).otherSteps(this.awaitRetry); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [translationStatus], channels: [retryRequests] }; }
  retryTranslation(ctx: Context): void { retryRequests.publish(ctx, 'retry'); }
}
declareRPCMethod(TranslationFlow, 'retryTranslation');
