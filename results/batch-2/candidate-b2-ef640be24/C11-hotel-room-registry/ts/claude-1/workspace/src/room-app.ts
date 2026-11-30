import { createHash } from "node:crypto";
import {
  AttributeMatch,
  Client,
  FlowAlreadyStartedError,
  FlowNotFoundError,
  IdReusePolicy,
  InitialAttribute,
  Registry,
  RequestTimeoutError,
  RpcLockConflictError,
  Worker,
  openBlobCache,
} from "@superdurable/dex";
import type { KeyCardService } from "./key-cards.js";
import {
  ROOM_STATES_STORE,
  RoomFlow,
  roomHousekeepingNotes,
  roomKeyCardResult,
  roomLastCleanedAt,
  roomRateClass,
  roomRevision,
  roomStatus,
} from "./room-flow.js";
import {
  roomFlowId,
  validateRoomDetails,
  validateRoomPatch,
  type RoomDetails,
  type RoomPatch,
  type RoomState,
  type RoomStatus,
} from "./room-model.js";

/** Registering an existing room with different details. */
export class RoomConflictError extends Error {}
/** The change was not applied; the person should try again. */
export class TryAgainError extends Error {}
export class RoomNotFoundError extends Error {}

const LOCK_RETRY_DELAYS_MS = [50, 150];

export interface RoomApplication {
  /** Returns as soon as the room's record is saved. Key cards are set up afterwards. */
  registerRoom(details: RoomDetails): Promise<RoomState>;
  /** Applies a partial change. Throws TryAgainError when it could not be applied. */
  changeRoom(hotelCode: string, roomNumber: string, patch: RoomPatch): Promise<bigint>;
  getRoom(hotelCode: string, roomNumber: string): Promise<RoomState>;
  /** Yields the current state, then every later state; may skip replaced states, never ends on a stale one. */
  watchRoom(hotelCode: string, roomNumber: string, signal: AbortSignal): AsyncGenerator<RoomState>;
  stop(): Promise<void>;
}

export async function startRoomApplication(
  serverAddress: string,
  blobCacheDirectory: string,
  keyCards: KeyCardService,
): Promise<RoomApplication> {
  const room = new RoomFlow(keyCards);
  const registry = new Registry([room]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 64 << 20 });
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

  async function getRoom(hotelCode: string, roomNumber: string): Promise<RoomState> {
    try {
      // One call reads a consistent snapshot of the committed Attributes.
      const [status, rateClass, notes, cleanedAt, keyCardResult, revision] = await client.getAttributes(
        roomFlowId(hotelCode, roomNumber),
        roomStatus,
        roomRateClass,
        roomHousekeepingNotes,
        roomLastCleanedAt,
        roomKeyCardResult,
        roomRevision,
      );
      return {
        hotelCode,
        roomNumber,
        status: (status ?? "clean_vacant") as RoomStatus,
        rateClass: rateClass ?? "",
        housekeepingNotes: notes ?? "",
        lastCleanedAt: cleanedAt,
        keyCardResult,
        revision: revision ?? 0n,
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) throw new RoomNotFoundError(`${hotelCode}~${roomNumber}`);
      throw error;
    }
  }

  return {
    async registerRoom(input) {
      const details = validateRoomDetails(input);
      const flowId = roomFlowId(details.hotelCode, details.roomNumber);
      // The request ID covers every detail: same details attach to the existing room (key cards are
      // not set up again); different details cannot attach and are refused.
      const requestId = `register-${createHash("sha256").update(JSON.stringify([
        details.hotelCode, details.roomNumber, details.rateClass, details.housekeepingNotes,
      ])).digest("hex")}`;
      try {
        await client.startFlow(room, flowId, details, {
          requestId,
          ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.DISALLOW,
          attributes: [
            InitialAttribute.of(roomStatus, "clean_vacant"),
            InitialAttribute.of(roomRateClass, details.rateClass),
            InitialAttribute.of(roomHousekeepingNotes, details.housekeepingNotes),
            InitialAttribute.of(roomRevision, 1n),
          ],
          configOverride: { attributeStoreNames: [ROOM_STATES_STORE] },
        });
      } catch (error: unknown) {
        if (error instanceof FlowAlreadyStartedError) {
          throw new RoomConflictError(`room ${flowId} exists with different details`);
        }
        throw error;
      }
      return getRoom(details.hotelCode, details.roomNumber);
    },

    async changeRoom(hotelCode, roomNumber, input) {
      const patch = validateRoomPatch(input);
      for (let attempt = 0; ; attempt++) {
        try {
          return await client.invokeRPC(room.applyRoomChange, roomFlowId(hotelCode, roomNumber), patch);
        } catch (error: unknown) {
          if (!(error instanceof RpcLockConflictError)) throw error;
          // A held lock means the handler never ran, so a retry cannot double-apply.
          const delay = LOCK_RETRY_DELAYS_MS[attempt];
          if (delay === undefined) throw new TryAgainError("room is being changed by someone else; try again");
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    },

    getRoom,

    async *watchRoom(hotelCode, roomNumber, signal) {
      const flowId = roomFlowId(hotelCode, roomNumber);
      let shown = await getRoom(hotelCode, roomNumber);
      yield shown;
      while (!signal.aborted) {
        try {
          // Returns at once if the revision already passed `shown`, so no change is missed.
          await client.waitForAttributeMatch(flowId, roomRevision, AttributeMatch.greaterThan(shown.revision), {
            requestTimeoutMs: 30_000,
          });
        } catch (error: unknown) {
          if (error instanceof RequestTimeoutError) continue;
          throw error;
        }
        shown = await getRoom(hotelCode, roomNumber);
        yield shown;
      }
    },

    async stop() {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
