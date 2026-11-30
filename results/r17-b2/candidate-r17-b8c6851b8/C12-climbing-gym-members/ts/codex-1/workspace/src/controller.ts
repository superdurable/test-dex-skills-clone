import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, InitialAttribute,
  Registry, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex";
import {
  normalizeCard, parseMemberUpdate, parseRegistration,
  type CheckIn, type Member, type MemberUpdate, type Registration, type RegistrationResult, type UpdateResult,
} from "./domain.js";
import {
  ACTIVE_CHUNK, GymFlow, PAGE_SIZE, checkInAt, chunkIndex, gymPhase, logChunks, logHead, members,
  type GymPhase,
} from "./gym-flow.js";

export type {
  CheckIn, Member, MemberDetails, MemberUpdate, Registration, RegistrationResult, UpdateResult,
} from "./domain.js";

export interface GymRun {
  readonly gymId: string;
  readonly flowId: string;
  readonly runId: string;
}

export interface GymState {
  readonly phase: GymPhase;
  readonly checkInCount: number;
}

export interface CheckInCursor {
  readonly runId: string;
  readonly endSequence: number;
}

export interface CheckInPage {
  readonly entries: readonly CheckIn[];
  readonly cursor: CheckInCursor;
  readonly nextCursor: CheckInCursor | null;
}

export class GymClosedError extends Error {
  constructor(gym: GymRun) {
    super(`Gym ${gym.gymId} is closed`);
    this.name = "GymClosedError";
  }
}

function requireOpen(gym: GymRun, phase: string | undefined): void {
  if (phase !== "open") {
    throw new GymClosedError(gym);
  }
}

function memberWriteOptions(card: string, requestId: string) {
  return {
    requestId,
    lockAttributeMapInstances: [members.lock(card)],
    loadAttributeMapInstances: [members.load(card)],
  };
}

export class GymController {
  constructor(private readonly client: Client, private readonly flow: GymFlow) {}

  async openGym(gymId: string, requestId: string = randomUUID()): Promise<GymRun> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(gymId)) {
      throw new TypeError("Gym ID must start with an ASCII letter or digit and contain up to 64 letters, digits, underscores, or hyphens");
    }
    const flowId = `gym-${gymId}`;
    const runId = await this.client.startFlow(this.flow, flowId, undefined, {
      requestId,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
      attributes: [
        InitialAttribute.of(gymPhase, "open"),
        InitialAttribute.of(logHead, { count: 0, lastTimeMs: 0 }),
      ],
    });
    return { gymId, flowId, runId };
  }

  async closeGym(gym: GymRun): Promise<void> {
    try {
      await this.client.invokeRPCWithOptions(
        this.flow.requestDeparture, gym.flowId, { requestId: "gym-departure" }, gym.runId,
      );
    } catch (error) {
      if (!(error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError)) {
        throw error;
      }
    }
    const result = await this.client.waitForFlow(gym.flowId, 30_000, gym.runId);
    if (result.status !== "completed") {
      throw new Error(`Gym ${gym.gymId} ended with status ${result.status}`);
    }
  }

  async getGymState(gym: GymRun): Promise<GymState> {
    const [phase, head] = await this.client.getFlowRunAttributes(gym.flowId, gym.runId, gymPhase, logHead);
    if ((phase !== "open" && phase !== "closed") || head === undefined) {
      throw new Error(`Gym ${gym.gymId} is missing its lifecycle state`);
    }
    return { phase, checkInCount: head.count };
  }

  async registerMember(gym: GymRun, input: Registration, requestId: string = randomUUID()): Promise<RegistrationResult> {
    const registration = parseRegistration(input);
    try {
      return await this.client.invokeRPCWithOptions(
        this.flow.registerMember, gym.flowId, registration,
        memberWriteOptions(registration.cardNumber, `register/${requestId}`), gym.runId,
      );
    } catch (error) {
      if (error instanceof RpcLockConflictError) {
        return { kind: "busy" };
      }
      throw error;
    }
  }

  async getMember(gym: GymRun, cardNumber: string): Promise<Member | null> {
    const [phase, member] = await this.client.getFlowRunAttributes(
      gym.flowId, gym.runId, gymPhase, members.instance(normalizeCard(cardNumber)),
    );
    requireOpen(gym, phase);
    return member ?? null;
  }

  async updateMember(gym: GymRun, input: MemberUpdate, requestId: string = randomUUID()): Promise<UpdateResult> {
    const update = parseMemberUpdate(input);
    try {
      return await this.client.invokeRPCWithOptions(
        this.flow.updateMember, gym.flowId, update,
        memberWriteOptions(update.cardNumber, `update/${requestId}`), gym.runId,
      );
    } catch (error) {
      if (error instanceof RpcLockConflictError) {
        return { kind: "busy" };
      }
      throw error;
    }
  }

  async recordCheckIn(gym: GymRun, cardNumber: string, requestId: string = randomUUID()): Promise<CheckIn> {
    const input = { cardNumber: normalizeCard(cardNumber) };
    const options = { requestId: `check-in/${requestId}` };
    const retryDelaysMs = [10, 20, 40, 80, 160, 320, 640];
    for (const backoffMs of retryDelaysMs) {
      try {
        return await this.client.invokeRPCWithOptions(this.flow.recordCheckIn, gym.flowId, input, options, gym.runId);
      } catch (error) {
        if (!(error instanceof RpcLockConflictError)) {
          throw error;
        }
        // Older Servers reject fresh lock contention immediately. Stagger those retries.
        await delay(backoffMs + Math.random() * backoffMs);
      }
    }
    return this.client.invokeRPCWithOptions(this.flow.recordCheckIn, gym.flowId, input, options, gym.runId);
  }

  async getCheckIns(gym: GymRun, cursor?: CheckInCursor): Promise<CheckInPage> {
    if (cursor === undefined) {
      const state = await this.getGymState(gym);
      requireOpen(gym, state.phase);
      cursor = { runId: gym.runId, endSequence: state.checkInCount };
      if (cursor.endSequence === 0) {
        return { entries: [], cursor, nextCursor: null };
      }
    }

    const { endSequence } = cursor;
    if (cursor.runId !== gym.runId || !Number.isSafeInteger(endSequence) || endSequence < 0) {
      throw new RangeError("Invalid check-in cursor for this gym run");
    }
    if (endSequence === 0) {
      requireOpen(gym, (await this.getGymState(gym)).phase);
      return { entries: [], cursor, nextCursor: null };
    }

    const startSequence = Math.max(1, endSequence - PAGE_SIZE + 1);
    const firstChunk = chunkIndex(startSequence);
    const lastChunk = chunkIndex(endSequence);
    const sealedReads = [logChunks.instance(String(firstChunk))];
    if (firstChunk !== lastChunk) {
      sealedReads.push(logChunks.instance(String(lastChunk)));
    }

    // The chunk may become sealed while this cursor is in use. Read both locations
    // with the head in the same committed snapshot so rollover is invisible to the page.
    const [phase, head, active, ...sealed] = await this.client.getFlowRunAttributes(
      gym.flowId, gym.runId, gymPhase, logHead, logChunks.instance(ACTIVE_CHUNK), ...sealedReads,
    );
    requireOpen(gym, phase);
    if (head === undefined || endSequence > head.count) {
      throw new RangeError("Cursor is ahead of the check-in log");
    }

    const activeIndex = Math.floor(head.count / PAGE_SIZE);
    const entries: CheckIn[] = [];
    for (let sequence = endSequence; sequence >= startSequence; sequence--) {
      const index = chunkIndex(sequence);
      const chunk = index === activeIndex ? active : sealed[index - firstChunk];
      const entry = chunk?.[(sequence - 1) % PAGE_SIZE];
      if (entry === undefined) {
        throw new Error(`Missing check-in sequence ${sequence} for gym ${gym.gymId}`);
      }
      entries.push(checkInAt(sequence, entry));
    }
    const nextCursor = startSequence === 1 ? null : { runId: gym.runId, endSequence: startSequence - 1 };
    return { entries, cursor, nextCursor };
  }
}

export interface GymApplicationOptions {
  readonly serverAddress: string;
  readonly blobCacheDirectory: string;
}

export async function startGymApplication({ serverAddress, blobCacheDirectory }: GymApplicationOptions) {
  const flow = new GymFlow();
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 64 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress, pull: { maxConcurrentTasks: 16 } });
  const client = new Client(registry, blobCache, { serverAddress });

  async function shutdown(): Promise<void> {
    try {
      await worker.close();
    } finally {
      try {
        await client.close();
      } finally {
        blobCache.close();
      }
    }
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 15_000 });
  } catch (error) {
    await shutdown();
    throw error;
  }

  return { controller: new GymController(client, flow), shutdown };
}
