import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { FlowNotActiveOrNotFoundError, RpcLockConflictError } from "@superdurable/dex";
import type { Client, FlowInfo } from "@superdurable/dex";
import { PAGE_SIZE, archivedChunkKeys, logChunks, members } from "./gym-flow.js";
import type { GymFlow } from "./gym-flow.js";
import { normalizeCardNumber, validateMember, validatePatch } from "./model.js";
import type { CheckIn, CheckInPage, Member, MemberDetails, MemberPatch } from "./model.js";

function gymFlowId(gymId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(gymId)) {
    throw new TypeError("Gym ID must contain 1–80 ASCII letters, digits, underscores, or hyphens");
  }
  return `climbing-gym-${gymId}`;
}

interface PagePosition {
  readonly flowId: string;
  readonly runId: string;
  readonly end: number;
}

function encodeCursor(position: PagePosition): string {
  return Buffer.from(JSON.stringify(position)).toString("base64url");
}

function decodeCursor(cursor: string, flowId: string): PagePosition {
  try {
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) throw new Error();
    const position: Partial<PagePosition> = JSON.parse(Buffer.from(cursor, "base64url").toString());
    const { flowId: cursorFlowId, runId, end } = position;
    if (cursorFlowId === flowId && typeof runId === "string" && runId &&
        typeof end === "number" && Number.isSafeInteger(end) && end >= 0) {
      return { flowId, runId, end };
    }
  } catch {
    throw new TypeError("Invalid check-in page cursor");
  }
  throw new TypeError("Invalid check-in page cursor for this gym");
}

function memberSelection(cardNumber: string, requestId: string) {
  return {
    requestId,
    lockAttributeMapInstances: [members.lock(cardNumber)],
    loadAttributeMapInstances: [members.load(cardNumber)],
  };
}

async function retryLockConflict<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError) || attempt >= 8) throw error;
      await delay(Math.min(250, 10 * 2 ** attempt) + Math.random() * 20);
    }
  }
}

export class GymController {
  constructor(private readonly client: Client, private readonly flow: GymFlow) {}

  async joinGym(gymId: string, requestId: string = randomUUID()) {
    const flowId = gymFlowId(gymId);
    const runId = await this.client.startFlow(this.flow, flowId, undefined, {
      requestId, ignoreAlreadyStarted: true,
    });
    return { flowId, runId };
  }

  async status(gymId: string): Promise<FlowInfo> {
    return this.client.describeFlow(gymFlowId(gymId));
  }

  async registerMember(
    gymId: string, cardNumber: string, details: MemberDetails, requestId: string = randomUUID(),
  ): Promise<Member> {
    const member = validateMember({ ...details, cardNumber });
    const result = await this.client.invokeRPCWithOptions(
      this.flow.registerMember, gymFlowId(gymId), member,
      memberSelection(member.cardNumber, `register:${requestId}`),
    );
    if (result.status === "saved") return result.member;
    if (result.status === "duplicate") throw new Error(`Card ${member.cardNumber} is already registered`);
    throw new Error("Gym is closing");
  }

  async lookupMember(gymId: string, cardNumber: string): Promise<Member | null> {
    const instance = members.instance(normalizeCardNumber(cardNumber));
    const [member] = await this.client.getAttributes(gymFlowId(gymId), instance);
    return member ?? null;
  }

  async updateMember(
    gymId: string, cardNumber: string, patch: MemberPatch, requestId: string = randomUUID(),
  ): Promise<Member> {
    const canonical = normalizeCardNumber(cardNumber);
    const result = await this.client.invokeRPCWithOptions(
      this.flow.updateMember, gymFlowId(gymId), { cardNumber: canonical, patch: validatePatch(patch) },
      memberSelection(canonical, `update:${requestId}`),
    );
    if (result.status === "saved") return result.member;
    if (result.status === "missing") throw new Error(`Card ${canonical} is not registered`);
    throw new Error("Gym is closing");
  }

  async checkIn(gymId: string, cardNumber: string, requestId: string = randomUUID()): Promise<CheckIn> {
    const flowId = gymFlowId(gymId);
    const input = { cardNumber: normalizeCardNumber(cardNumber) };
    const result = await retryLockConflict(() => this.client.invokeRPCWithOptions(
      this.flow.appendCheckIn, flowId, input, { requestId: `check-in:${requestId}` },
    ));
    if (result.status === "saved") return result.entry;
    throw new Error("Gym is closing");
  }

  async readCheckIns(gymId: string, cursor?: string): Promise<CheckInPage> {
    const flowId = gymFlowId(gymId);
    const position = cursor === undefined
      ? { flowId, ...await this.client.invokeRPC(this.flow.readLogHead, flowId) }
      : decodeCursor(cursor, flowId);
    const { end, runId } = position;
    const entries = await this.client.invokeRPCWithOptions(
      this.flow.readCheckInPage, flowId, { end }, {
        loadAttributeMapInstances: archivedChunkKeys(end).map(key => logChunks.load(key)),
      }, runId,
    );
    return {
      entries,
      cursor: encodeCursor(position),
      nextCursor: end > PAGE_SIZE ? encodeCursor({ ...position, end: end - PAGE_SIZE }) : null,
    };
  }

  async leaveGym(gymId: string): Promise<FlowInfo> {
    const flowId = gymFlowId(gymId);
    try {
      await retryLockConflict(() => this.client.invokeRPCWithOptions(
        this.flow.requestLeave, flowId, { requestId: "leave-gym" },
      ));
    } catch (error) {
      if (!(error instanceof FlowNotActiveOrNotFoundError)) throw error;
      const info = await this.status(gymId);
      if (info.status === "completed") return info;
      throw error;
    }
    const result = await this.client.waitForFlow(flowId, 30_000);
    if (result.status !== "completed") throw new Error(`Gym flow ended with status ${result.status}`);
    return this.status(gymId);
  }
}
