import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  Client, FlowNotActiveOrNotFoundError, IdReusePolicy, Registry, RpcLockConflictError, Worker,
  openBlobCache,
} from "@superdurable/dex";
import {
  ClimbingGym, CURRENT_CHUNK, PAGE_SIZE, chunkKey, logChunks, logHead, members, normalizeCardNumber,
  type CheckIn, type Member, type MemberUpdate, type Registration, type RegistrationResult,
  type UpdateResult,
} from "./gym-flow.js";

export interface PageCursor {
  readonly runId: string;
  readonly endSequence: number;
}

export interface CheckInPage {
  /** Pass this cursor to read this exact page again. */
  readonly cursor: PageCursor;
  readonly entries: readonly CheckIn[];
  readonly nextCursor: PageCursor | null;
}

export class GymController {
  constructor(private readonly client: Client, private readonly flow: ClimbingGym) {}

  private flowId(gymId: string): string {
    const id = gymId.trim();
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new TypeError("Invalid gym enrollment ID");
    return `climbing-gym-${id}`;
  }

  joinChain(gymId: string, requestId: string = randomUUID()) {
    return this.client.startFlow(this.flow, this.flowId(gymId), undefined, {
      idReusePolicy: IdReusePolicy.DISALLOW, requestId,
    });
  }

  gymStatus(gymId: string) {
    return this.client.describeFlow(this.flowId(gymId));
  }

  private async openGym(gymId: string) {
    const info = await this.gymStatus(gymId);
    if (info.status !== "running") throw new Error(`Gym enrollment ${gymId} is closed`);
    return info;
  }

  async leaveChain(gymId: string) {
    const flowId = this.flowId(gymId);
    try {
      await this.client.invokeRPCWithOptions(this.flow.leaveChain, flowId, { requestId: "leave-chain" });
    } catch (error) {
      // Already closed is a successful repeat only when the enrollment completed.
      if (!(error instanceof FlowNotActiveOrNotFoundError)) throw error;
      if ((await this.gymStatus(gymId)).status !== "completed") throw error;
    }
    const result = await this.client.waitForFlow(flowId, 30_000);
    if (result.status !== "completed") throw new Error(`Gym closed with status ${result.status}`);
    return result.status;
  }

  registerMember(gymId: string, input: Registration, requestId: string = randomUUID()): Promise<RegistrationResult> {
    const cardNumber = normalizeCardNumber(input.cardNumber);
    return this.client.invokeRPCWithOptions(
      this.flow.registerMember, this.flowId(gymId), { ...input, cardNumber },
      {
        requestId: `register:${requestId}`,
        loadAttributeMapInstances: [members.load(cardNumber)],
        lockAttributeMapInstances: [members.lock(cardNumber)],
      },
    );
  }

  async findMember(gymId: string, rawCardNumber: string): Promise<Member | undefined> {
    const cardNumber = normalizeCardNumber(rawCardNumber);
    const { flowId } = await this.openGym(gymId);
    const [member] = await this.client.getAttributes(flowId, members.instance(cardNumber));
    return member;
  }

  async updateMember(gymId: string, input: MemberUpdate, requestId: string = randomUUID()): Promise<UpdateResult> {
    const cardNumber = normalizeCardNumber(input.cardNumber);
    try {
      return await this.client.invokeRPCWithOptions(
        this.flow.updateMember, this.flowId(gymId), { ...input, cardNumber },
        {
          requestId: `update:${requestId}`,
          loadAttributeMapInstances: [members.load(cardNumber)],
          lockAttributeMapInstances: [members.lock(cardNumber)],
        },
      );
    } catch (error) {
      if (error instanceof RpcLockConflictError) return { kind: "retry" };
      throw error;
    }
  }

  async addCheckIn(gymId: string, rawCardNumber: string, requestId: string = randomUUID()): Promise<CheckIn> {
    const cardNumber = normalizeCardNumber(rawCardNumber);
    const flowId = this.flowId(gymId);
    for (let backoffMs = 5; ; backoffMs = Math.min(2 * backoffMs, 150)) {
      try {
        return await this.client.invokeRPCWithOptions(
          this.flow.addCheckIn, flowId, { cardNumber }, { requestId: `check-in:${requestId}` },
        );
      } catch (error) {
        if (!(error instanceof RpcLockConflictError)) throw error;
        await delay(backoffMs + Math.random() * backoffMs);
      }
    }
  }

  async readCheckIns(gymId: string, cursor?: PageCursor): Promise<CheckInPage> {
    const { flowId, runId } = await this.openGym(gymId);
    if (!cursor) {
      const [head] = await this.client.getAttributes(flowId, logHead);
      cursor = { runId, endSequence: head?.count ?? 0 };
    }
    const { endSequence } = cursor;
    if (cursor.runId !== runId || !Number.isSafeInteger(endSequence) || endSequence < 0) {
      throw new RangeError("Invalid check-in cursor for this gym enrollment");
    }
    if (endSequence === 0) return { cursor, entries: [], nextCursor: null };

    const startSequence = Math.max(1, endSequence - PAGE_SIZE + 1);
    const newestChunk = Math.floor((endSequence - 1) / PAGE_SIZE);
    const oldestChunk = Math.floor((startSequence - 1) / PAGE_SIZE);
    const chunkIndices = newestChunk === oldestChunk ? [newestChunk] : [newestChunk, oldestChunk];
    const [head, current, ...archived] = await this.client.getAttributes(
      flowId, logHead, logChunks.instance(CURRENT_CHUNK),
      ...chunkIndices.map((index) => logChunks.instance(chunkKey(index))),
    );

    if (!head || endSequence > head.count) throw new RangeError("Check-in cursor is past the log head");
    const activeIndex = Math.floor(head.count / PAGE_SIZE);
    const chunks = new Map(chunkIndices.map((index, position) => [
      index, index === activeIndex ? current : archived[position],
    ]));

    const entries: CheckIn[] = [];
    for (let sequence = endSequence; sequence >= startSequence; sequence--) {
      const index = sequence - 1;
      const row = chunks.get(Math.floor(index / PAGE_SIZE))?.[index % PAGE_SIZE];
      if (!row) throw new Error(`Missing check-in at sequence ${sequence}`);
      const [cardNumber, timestampMs] = row;
      entries.push({ sequence, cardNumber, checkedInAt: new Date(timestampMs).toISOString() });
    }
    return {
      cursor, entries,
      nextCursor: startSequence > 1 ? { runId, endSequence: startSequence - 1 } : null,
    };
  }
}

export async function startGymController(options: {
  readonly serverAddress: string;
  readonly blobCacheDirectory: string;
}) {
  await mkdir(options.blobCacheDirectory, { recursive: true });
  const flow = new ClimbingGym();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 64 * 1024 * 1024 });
  const serverOptions = { serverAddress: options.serverAddress };
  const worker = new Worker(registry, cache, serverOptions);
  const client = new Client(registry, cache, serverOptions);
  async function close() {
    try {
      await worker.close();
    } finally {
      try {
        await client.close();
      } finally {
        cache.close();
      }
    }
  }
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    return { controller: new GymController(client, flow), close };
  } catch (error) {
    await close();
    throw error;
  }
}
