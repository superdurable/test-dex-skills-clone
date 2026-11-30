import {
  Attribute, Channel, Client, FlowAlreadyStartedError, FlowTimeoutPolicy, IdReusePolicy, StepList,
  Timer, Wait, deadEnd, forceComplete, goTo, jsonCodec, stringCodec, voidCodec, declareRPCMethod,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";
import { panel } from "./panel.js";

export interface FieldworkInput {
  readonly fieldworkNumber: string;
  readonly panelId: string;
  readonly questionnaire: string;
}

/** How a fieldwork ended. `timedOut` is set when the 30-day limit ended it. */
export interface FieldworkResult {
  readonly status: "completed" | "failed" | "stopped";
  readonly responseCount?: number;
  readonly timedOut?: boolean;
}

export const FIELDWORK_MAX_MS = 30 * 24 * 3600_000;
const POLL_MS = Number(process.env.FIELDWORK_POLL_MS ?? 10_000);

const inputCodec = jsonCodec<FieldworkInput>({
  typeName: "FieldworkInput",
  decode: (v) => {
    const c = v as Partial<FieldworkInput>;
    if (typeof c.fieldworkNumber !== "string" || typeof c.panelId !== "string" || typeof c.questionnaire !== "string") {
      throw new TypeError("invalid FieldworkInput");
    }
    return { fieldworkNumber: c.fieldworkNumber, panelId: c.panelId, questionnaire: c.questionnaire };
  },
});
export const fieldworkResultCodec = jsonCodec<FieldworkResult>({ typeName: "FieldworkResult" });

const stateAttribute = new Attribute("fieldwork-state", stringCodec); // running | completed | failed | stopped
const resultAttribute = new Attribute("fieldwork-result", fieldworkResultCodec);
const inputAttribute = new Attribute("fieldwork-input", inputCodec);
const stopRequests = new Channel("stop-requests", stringCodec);

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Starts the fieldwork on the panel with a reference that is stable across retries."
class StartPanelFieldwork implements Step<FieldworkInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "StartPanelFieldwork"; }
  public async execute(context: AsyncContext, input: FieldworkInput): Promise<StepDecision> {
    inputAttribute.set(context, input);
    stateAttribute.set(context, "running");
    // One reference per run: retries of this Step repeat the start safely; a later run starts again.
    await panel.start(`${context.flowId}:${context.runId}`, input.fieldworkNumber, input.panelId,
      input.questionnaire, context.cancellationSignal);
    return goTo(PollPanelFieldwork, input);
  }
}

// dex:group group-id:run group-label:"Run"
// dex:explanation text:"Waits for a stop request or the next poll, then ends the fieldwork when the panel reports an end."
class PollPanelFieldwork implements Step<FieldworkInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "PollPanelFieldwork"; }
  public waitFor(context: Context, _input: FieldworkInput): Wait {
    const remaining = Math.max(0, context.flowStartedAt.getTime() + FIELDWORK_MAX_MS - Date.now());
    return Wait.anyOf(stopRequests.forOne(), Timer.byDuration(Math.max(1000, Math.min(POLL_MS, remaining)), "poll"));
  }
  public async execute(context: AsyncContext, input: FieldworkInput): Promise<StepDecision> {
    const stopped = stopRequests.results(context).length > 0;
    const expired = Date.now() - context.flowStartedAt.getTime() >= FIELDWORK_MAX_MS;
    if (stopped || expired) {
      const answer = await panel.stop(input.fieldworkNumber, context.cancellationSignal);
      return finish(context, toResult(answer, expired && !stopped));
    }
    const answer = await panel.status(input.fieldworkNumber, context.cancellationSignal);
    if (answer.status === "running") return goTo(PollPanelFieldwork, input);
    return finish(context, toResult(answer, false));
  }
}

function toResult(answer: { status: string; response_count?: number }, timedOut: boolean): FieldworkResult {
  const status = answer.status === "completed" ? "completed" : answer.status === "failed" ? "failed" : "stopped";
  return { status, ...(status === "completed" ? { responseCount: answer.response_count ?? 0 } : {}), ...(timedOut ? { timedOut } : {}) };
}

function finish(context: Context, result: FieldworkResult): StepDecision {
  stateAttribute.set(context, result.status);
  resultAttribute.set(context, result);
  return forceComplete(result);
}

/** One fieldwork on one panel. The Flow ID is the fieldwork number. */
export class FieldworkFlow implements Flow<FieldworkInput> {
  private readonly start = new StartPanelFieldwork();
  private readonly poll = new PollPanelFieldwork();

  public getFlowType(): string { return "FieldworkFlow"; }
  public getSteps(): StepList<FieldworkInput> { return StepList.startStep(this.start).otherSteps(this.poll); }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [stateAttribute, resultAttribute, inputAttribute], channels: [stopRequests] };
  }

  /** Safety net: ends fieldwork if the Flow timeout fires. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const input = inputAttribute.get(context);
    if (input) await panel.stop(input.fieldworkNumber, context.cancellationSignal);
    return finish(context, { status: "stopped", timedOut: true });
  }

  public requestStop(context: Context): RPCResult<void> {
    stopRequests.publish(context, "stop");
    return { output: undefined };
  }
  public readState(context: Context): RPCResult<FieldworkResult | null> {
    const result = resultAttribute.get(context);
    return { output: result ?? null };
  }
}
declareRPCMethod(FieldworkFlow, "requestStop", { outputCodec: voidCodec });
declareRPCMethod(FieldworkFlow, "readState", { outputCodec: jsonCodec<FieldworkResult | null>({ typeName: "FieldworkResultOrNull" }) });

export const fieldworkAttributes = { stateAttribute, resultAttribute, inputAttribute };
export { deadEnd };

/** Starts (or joins, or restarts after an end) fieldwork. A repeated requestId starts it once. */
export async function startFieldwork(client: Client, flow: FieldworkFlow, input: FieldworkInput, requestId: string): Promise<void> {
  try {
    await client.startFlow(flow, input.fieldworkNumber, input, {
      requestId,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
      timeoutMs: FIELDWORK_MAX_MS + 24 * 3600_000,
      timeoutPolicy: FlowTimeoutPolicy.HANDLER,
    });
  } catch (error) {
    if (!(error instanceof FlowAlreadyStartedError)) throw error; // running by another request: join it
  }
}
