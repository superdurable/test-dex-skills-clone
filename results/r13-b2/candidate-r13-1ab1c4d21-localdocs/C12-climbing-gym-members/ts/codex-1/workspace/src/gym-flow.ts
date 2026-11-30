import {
  Attribute, AttributeMap, Channel, StepList, Wait, booleanCodec, declareRPCMethod,
  forceComplete, jsonCodec, voidCodec,
} from "@superdurable/dex";
import type { Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision } from "@superdurable/dex";
import {
  normalizeCardNumber, validateMember, validatePatch,
} from "./model.js";
import type { CheckIn, Member, MemberPatch } from "./model.js";

export const PAGE_SIZE = 100;
export const members = new AttributeMap("members", jsonCodec<Member>({ typeName: "Member" }));
const closing = new Attribute("closing", booleanCodec);
const leaveRequests = new Channel("leave-requests", voidCodec);

type LogEntry = readonly [cardNumber: string, timeMs: number];
interface LogHead {
  readonly count: number;
  readonly lastTimeMs: number;
}

const logHead = new Attribute("log-head", jsonCodec<LogHead>());
export const logChunks = new AttributeMap("check-in-chunks", jsonCodec<readonly LogEntry[]>());
const TAIL = "tail";

type MemberWriteResult =
  | { readonly status: "saved"; readonly member: Member }
  | { readonly status: "duplicate" | "missing" | "closed" };

type CheckInResult =
  | { readonly status: "saved"; readonly entry: CheckIn }
  | { readonly status: "closed" };

function publicEntry(entry: LogEntry): CheckIn {
  const [cardNumber, timeMs] = entry;
  return { cardNumber, checkedInAt: new Date(timeMs).toISOString() };
}

export function archivedChunkKeys(end: number): string[] {
  if (end === 0) return [];
  const firstChunk = Math.floor(Math.max(0, end - PAGE_SIZE) / PAGE_SIZE);
  const lastChunk = Math.floor((end - 1) / PAGE_SIZE);
  return firstChunk === lastChunk ? [String(firstChunk)] : [String(firstChunk), String(lastChunk)];
}

// dex:group group-id:lifecycle group-label:"Gym lifecycle"
// dex:explanation text:"Wait for the gym to leave the chain, then close its directory and check-in log together."
class CloseGym implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "CloseGym";
  }

  waitFor(): Wait {
    return Wait.until(leaveRequests.forOne());
  }

  execute(_context: Context, _input: void): StepDecision {
    return forceComplete();
  }
}

export class GymFlow implements Flow<void> {
  private readonly closeGym = new CloseGym();

  getFlowType(): string {
    return "GymFlow";
  }

  getSteps(): StepList<void> {
    return StepList.startStep(this.closeGym);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [closing, members, logHead, logChunks], channels: [leaveRequests] };
  }

  registerMember(context: Context, input: Member): RPCResult<MemberWriteResult> {
    const member = validateMember(input);
    if (closing.get(context)) return { output: { status: "closed" } };
    if (members.get(context, member.cardNumber) !== undefined) {
      return { output: { status: "duplicate" } };
    }
    members.set(context, member.cardNumber, member);
    return { output: { status: "saved", member } };
  }

  updateMember(
    context: Context,
    input: { readonly cardNumber: string; readonly patch: MemberPatch },
  ): RPCResult<MemberWriteResult> {
    const cardNumber = normalizeCardNumber(input.cardNumber);
    const patch = validatePatch(input.patch);
    if (closing.get(context)) return { output: { status: "closed" } };
    const previous = members.get(context, cardNumber);
    if (previous === undefined) return { output: { status: "missing" } };
    const member = { ...previous, ...patch };
    members.set(context, cardNumber, member);
    return { output: { status: "saved", member } };
  }

  appendCheckIn(context: Context, input: { readonly cardNumber: string }): RPCResult<CheckInResult> {
    const card = normalizeCardNumber(input.cardNumber);
    if (closing.get(context)) return { output: { status: "closed" } };
    const head = logHead.get(context) ?? { count: 0, lastTimeMs: 0 };
    const timeMs = Math.max(Date.now(), head.lastTimeMs);
    const entry: LogEntry = [card, timeMs];
    const tail = [...(logChunks.get(context, TAIL) ?? []), entry];
    if (tail.length === PAGE_SIZE) {
      logChunks.set(context, String(Math.floor(head.count / PAGE_SIZE)), tail);
      logChunks.delete(context, TAIL);
    } else {
      logChunks.set(context, TAIL, tail);
    }
    logHead.set(context, { count: head.count + 1, lastTimeMs: timeMs });
    return { output: { status: "saved", entry: publicEntry(entry) } };
  }

  readLogHead(context: Context): RPCResult<{ readonly runId: string; readonly end: number }> {
    return { output: { runId: context.runId, end: logHead.get(context)?.count ?? 0 } };
  }

  readCheckInPage(
    context: Context,
    { end }: { readonly end: number },
  ): RPCResult<readonly CheckIn[]> {
    const count = logHead.get(context)?.count ?? 0;
    if (!Number.isSafeInteger(end) || end < 0 || end > count) {
      throw new RangeError("Invalid check-in page cursor");
    }

    const entries: CheckIn[] = [];
    const start = Math.max(0, end - PAGE_SIZE);
    const currentChunk = Math.floor(count / PAGE_SIZE);
    for (const key of archivedChunkKeys(end).reverse()) {
      const chunk = logChunks.get(context, Number(key) === currentChunk ? TAIL : key);
      const offset = Number(key) * PAGE_SIZE;
      const first = Math.max(0, start - offset);
      const last = Math.min(PAGE_SIZE, end - offset);
      if (chunk === undefined || chunk.length < last) {
        throw new Error("Expected check-in chunk is missing");
      }
      for (const entry of chunk.slice(first, last).reverse()) entries.push(publicEntry(entry));
    }
    return { output: entries };
  }

  requestLeave(context: Context): void {
    if (closing.get(context)) return;
    closing.set(context, true);
    leaveRequests.publish(context, undefined);
  }
}

declareRPCMethod(GymFlow, "registerMember", { isTransactional: true });
declareRPCMethod(GymFlow, "updateMember", { isTransactional: true });
declareRPCMethod(GymFlow, "appendCheckIn", {
  lockAttributes: [logHead.lock()],
  loadAttributeMapInstances: [logChunks.load(TAIL)],
});
declareRPCMethod(GymFlow, "readLogHead", {});
declareRPCMethod(GymFlow, "readCheckInPage", { loadAttributeMapInstances: [logChunks.load(TAIL)] });
declareRPCMethod(GymFlow, "requestLeave", { lockAttributes: [closing.lock()] });
