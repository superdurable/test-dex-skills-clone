import { createHash } from "node:crypto";
import {
  Client, FlowAlreadyStartedError, FlowNotFoundError, FlowNotActiveOrNotFoundError, IdReusePolicy,
  Registry, RequestTimeoutError, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex";
import {
  RoomChange, RoomDetails, RoomFlow, RoomView, initialRoomAttributes, keyCardResult, roomFlowId,
  validateRoomDetails, version, hotelCode, roomNumber, status, rateClass, housekeepingNotes, lastCleanedAt,
} from "./room-flow.js";

export type RegisterResult =
  | { readonly result: "registered" | "existing"; readonly room: RoomView | undefined }
  | { readonly result: "refused"; readonly reason: string };

export type ChangeResult =
  | { readonly result: "applied"; readonly room: RoomView }
  | { readonly result: "try-again"; readonly reason: string; readonly room?: RoomView }
  | { readonly result: "rejected"; readonly reason: string }
  | { readonly result: "not-found" };

/** Same details always give the same request ID; different details give a different one. */
function registrationRequestId(details: RoomDetails): string {
  const canonical = JSON.stringify([
    details.hotelCode, details.roomNumber, details.status, details.rateClass, details.housekeepingNotes, details.lastCleanedAt,
  ]);
  return `register-room-${createHash("sha256").update(canonical).digest("hex")}`;
}

export class RoomController {
  public constructor(
    private readonly client: Client,
    private readonly roomFlow: RoomFlow,
    private readonly stopApplication: () => Promise<void>,
  ) {}

  /** Manager action. Returns once the room record is saved; key cards finish later. */
  public async registerRoom(details: RoomDetails): Promise<RegisterResult> {
    const invalid = validateRoomDetails(details);
    if (invalid !== undefined) return { result: "refused", reason: invalid };
    const flowId = roomFlowId(details.hotelCode, details.roomNumber);
    try {
      await this.client.startFlow(this.roomFlow, flowId, details, {
        requestId: registrationRequestId(details),
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: initialRoomAttributes(details),
        configOverride: { attributeStoreNames: ["room_states"] },
      });
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return { result: "refused", reason: `room ${flowId} already exists with different details` };
      }
      throw error;
    }
    // A fresh start and an identical repeat both attach to the same run; the room is read afterwards.
    return { result: "registered", room: await this.getRoom(details.hotelCode, details.roomNumber) };
  }

  /** Front-desk and housekeeping action. */
  public async changeRoom(hotel: string, room: string, change: RoomChange): Promise<ChangeResult> {
    try {
      const out = await this.invokeWithShortRetry(() => this.client.invokeRPC(this.roomFlow.changeRoom, roomFlowId(hotel, room), change));
      if (out.outcome === "applied") return { result: "applied", room: out.room };
      if (out.outcome === "stale") return { result: "try-again", reason: "the room changed since you loaded it", room: out.room };
      return { result: "rejected", reason: out.reason };
    } catch (error: unknown) {
      if (error instanceof RpcLockConflictError) {
        return { result: "try-again", reason: "another change to this room is in progress" };
      }
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) {
        return { result: "not-found" };
      }
      throw error;
    }
  }

  /** A held lock is usually released within milliseconds; retry briefly, then surface the conflict. */
  private async invokeWithShortRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call();
      } catch (error: unknown) {
        if (!(error instanceof RpcLockConflictError) || attempt >= 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
      }
    }
  }

  /** Reads the committed state of one room, without a Worker round trip. */
  public async getRoom(hotel: string, room: string): Promise<RoomView | undefined> {
    try {
      const [h, n, s, r, notes, cleaned, keys, v] = await this.client.getAttributes(
        roomFlowId(hotel, room), hotelCode, roomNumber, status, rateClass, housekeepingNotes, lastCleanedAt, keyCardResult, version,
      );
      return {
        hotelCode: h ?? hotel, roomNumber: n ?? room, status: (s ?? "clean_vacant") as RoomView["status"],
        rateClass: r ?? "", housekeepingNotes: notes ?? "", lastCleanedAt: cleaned ?? "",
        keyCardResult: keys ?? "", version: String(v ?? 0n),
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  /**
   * Front-desk screen: yields the current state, then a newer one whenever the room's version moves.
   * Intermediate versions may be skipped; the last yielded state is never older than the latest committed one
   * at the time of the read, and the next wait starts from the version that read returned.
   */
  public async *watchRoom(hotel: string, room: string, signal?: AbortSignal): AsyncGenerator<RoomView> {
    const flowId = roomFlowId(hotel, room);
    let seen = -1n;
    while (!signal?.aborted) {
      const current = await this.getRoom(hotel, room);
      if (current === undefined) return;
      const currentVersion = BigInt(current.version);
      if (currentVersion > seen) {
        seen = currentVersion;
        yield current;
      }
      try {
        // Returns as soon as the version exceeds what was delivered; a change between the read and this
        // wait makes it return immediately, so the screen cannot stay on an old state.
        await this.client.waitForAttributeMatch(flowId, version, AttributeMatchGreater(seen), { requestTimeoutMs: 30_000 });
      } catch (error: unknown) {
        if (error instanceof RequestTimeoutError) continue;
        if (error instanceof FlowNotActiveOrNotFoundError) return;
        throw error;
      }
    }
  }

  public stop(): Promise<void> { return this.stopApplication(); }
}

import { AttributeMatch } from "@superdurable/dex";
function AttributeMatchGreater(value: bigint) { return AttributeMatch.greaterThan(value); }

export async function startRoomApplication(serverAddress: string, blobCacheDirectory: string): Promise<RoomController> {
  const roomFlow = new RoomFlow();
  const registry = new Registry([roomFlow]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 1 << 28 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress });
  return new RoomController(client, roomFlow, async () => {
    await worker.close();
    await client.close();
    blobCache.close();
  });
}
