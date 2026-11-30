import { Attribute, Channel, ExecuteFailure, StepList, Wait, goTo, gracefulComplete, jsonCodec, rpc, stringCodec, voidCodec, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface TranslationInput { customerId: string; documentId: string; accountId: string }
const inputCodec = jsonCodec<TranslationInput>({ typeName: 'TranslationInput', decode(value) {
  const v = value as Partial<TranslationInput>;
  if (!v || typeof v.customerId !== 'string' || typeof v.documentId !== 'string' || typeof v.accountId !== 'string') throw new TypeError('Invalid translation input');
  return v as TranslationInput;
}});
const status = new Attribute('Status', stringCodec);
const result = new Attribute('Result', stringCodec);
const retries = new Channel('RetryTranslation', voidCodec);

// This stub stands in for an idempotent vendor operation. It does not call a service.
async function translateDocument(_input: TranslationInput, _idempotencyKey: string): Promise<string> {
  return 'translated document';
}

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Translate the document using the assigned account."
class TranslateDocument implements Step<TranslationInput> {
  readonly inputCodec = inputCodec;
  getStepType(): string { return 'TranslateDocument'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 60_000, heartbeatTimeoutMs: 60_000, executeRetry: { maximumAttempts: 3, totalDurationMs: 200_000 }, executeFailure: ExecuteFailure.proceedTo(AwaitTranslationRetry) }; }
  async execute(context: Context, input: TranslationInput): Promise<StepDecision> {
    const translated = await translateDocument(input, context.flowId);
    status.set(context, 'completed');
    result.set(context, translated);
    return gracefulComplete(translated);
  }
}

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Wait for an operator to retry a failed translation."
class AwaitTranslationRetry implements Step<TranslationInput> {
  readonly inputCodec = inputCodec;
  getStepType(): string { return 'AwaitTranslationRetry'; }
  waitFor(): Wait { return Wait.until(retries.forOne()); }
  execute(_context: Context, input: TranslationInput): StepDecision { return goTo(TranslateDocument, input); }
}

export class TranslationFlow implements Flow<TranslationInput> {
  private readonly translate = new TranslateDocument();
  private readonly retry = new AwaitTranslationRetry();
  readonly status = status;
  readonly result = result;
  getFlowType(): string { return 'TranslationFlow'; }
  getSteps() { return StepList.startStep(this.translate).otherSteps(this.retry); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [status, result], channels: [retries] }; }
  @rpc({ inputCodec: voidCodec })
  retryTranslation(context: Context): void { retries.publish(context, undefined); }
}
