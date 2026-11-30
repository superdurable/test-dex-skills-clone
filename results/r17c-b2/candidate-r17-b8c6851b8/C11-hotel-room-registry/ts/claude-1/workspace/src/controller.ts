import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttributeMatch, Client, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, LongPollTimeoutError, Registry, RequestTimeoutError, RpcLockConflictError, Worker,
  openBlobCache,
} from "@superdurable/dex";
import {
  ROOM_STATUSES, RoomFlow, initialAttributes, roomAttributes, roomFlowId,
  type RoomDetails, type UpdateOutcome, type RoomSnapshot, type RoomStatus, type RoomUpdate,
} from "./room-flow.js";

export class RoomConflictError extends Error {}
export class RoomNotFoundError extends Error {}
/** The change was not applied; the person should try again. */
export class TryAgainError extends Error {}
export class InvalidRequestError extends Error {}

export interface RegisterRoomRequest {
  hotelCode: string;
  roomNumber: string;
  rateClass: string;
  housekeepingNotes?: string;
  /** Defaults to needs_cleaning: a new room has not been prepared yet. */
  status?: RoomStatus;
}

export interface RoomController {
  registerRoom(request: RegisterRoomRequest): Promise<RoomSnapshot>;
  getRoom(hotelCode: string, roomNumber: string): Promise<RoomSnapshot | null>;
  updateRoom(hotelCode: string, roomNumber: string, update: RoomUpdate): Promise<RoomSnapshot>;
  checkIn(hotelCode: string, roomNumber: string): Promise<RoomSnapshot>;
  checkOut(hotelCode: string, roomNumber: string): Promise<RoomSnapshot>;
  markCleaned(hotelCode: string, roomNumber: string): Promise<RoomSnapshot>;
  markNeedsCleaning(hotelCode: string, roomNumber: string): Promise<RoomSnapshot>;
  setOutOfOrder(hotelCode: string, roomNumber: string): Promise<RoomSnapshot>;
  setRateClass(hotelCode: string, roomNumber: string, rateClass: string): Promise<RoomSnapshot>;
  setHousekeepingNotes(hotelCode: string, roomNumber: string, notes: string): Promise<RoomSnapshot>;
  /**
   * Long-poll for the front-desk screen: resolves with the room as soon as its version is above
   * `afterVersion`, or with the current room (changed=false) after `timeoutMs`.
   */
  watchRoom(hotelCode: string, roomNumber: string, afterVersion: number, timeoutMs?: number):
    Promise<{ room: RoomSnapshot; changed: boolean }>;
  /** Calls `onRoom` for the current state and again after every change, skipping superseded states. */
  subscribeRoom(hotelCode: string, roomNumber: string, onRoom: (room: RoomSnapshot) => void, signal: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}

const REGISTRATION_WAIT_MS = 30_000;

function normalize(request: RegisterRoomRequest): RoomDetails {
  const hotelCode = (request.hotelCode ?? "").trim();
  const roomNumber = (request.roomNumber ?? "").trim();
  const status = request.status ?? "needs_cleaning";
  if (!hotelCode || !roomNumber) throw new InvalidRequestError("hotelCode and roomNumber are required");
  if (!request.rateClass?.trim()) throw new InvalidRequestError("rateClass is required");
  if (!ROOM_STATUSES.includes(status)) throw new InvalidRequestError(`unknown status ${status}`);
  return {
    hotelCode, roomNumber, status,
    rateClass: request.rateClass.trim(),
    housekeepingNotes: request.housekeepingNotes ?? "",
  };
}

/** The start's Request ID is a fingerprint of the details: same details = same start, others are refused. */
function fingerprint(details: RoomDetails): string {
  const canonical = JSON.stringify([details.hotelCode, details.roomNumber, details.rateClass, details.housekeepingNotes, details.status]);
  return `register-room:${createHash("sha256").update(canonical).digest("hex")}`;
}

export async function startRoomApplication(options: {
  serverAddress?: string;
  /** Attribute Store (PostgreSQL) that receives table room_states; "" disables the projection. */
  attributeStore?: string;
} = {}): Promise<RoomController> {
  const serverAddress = options.serverAddress ?? process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  let storeInUse = options.attributeStore ?? process.env.ROOM_ATTRIBUTE_STORE ?? "room_states";

  const roomFlow = new RoomFlow();
  const registry = new Registry([roomFlow]);
  const cacheDirectory = await mkdtemp(join(tmpdir(), "room-dex-"));
  const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    await rm(cacheDirectory, { recursive: true, force: true });
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress });
  const { version, registrationNumber } = roomAttributes;

  async function read(hotelCode: string, roomNumber: string): Promise<RoomSnapshot | null> {
    const a = roomAttributes;
    try {
      const [status, rateClass, notes, cleaned, reg, ks, ksSetup, ksLock, ksEnc, ver] = await client.getAttributes(
        roomFlowId(hotelCode, roomNumber),
        a.status, a.rateClass, a.housekeepingNotes, a.lastCleanedAt, a.registrationNumber,
        a.keyCardState, a.keyCardSetupId, a.keyCardLockId, a.keyCardEncoderProfile, a.version,
      );
      if (status === undefined) return null;
      return {
        hotelCode, roomNumber,
        status: status as RoomStatus,
        rateClass: rateClass ?? "",
        housekeepingNotes: notes ?? "",
        lastCleanedAt: cleaned ?? null,
        registrationNumber: reg ?? "",
        keyCards: { state: (ks ?? "pending") as "pending" | "ready" | "failed", setupId: ksSetup, lockId: ksLock, encoderProfile: ksEnc },
        version: Number(ver ?? 0n),
      };
    } catch (error) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) return null;
      throw error;
    }
  }

  async function registerRoom(request: RegisterRoomRequest): Promise<RoomSnapshot> {
    const details = normalize(request);
    const flowId = roomFlowId(details.hotelCode, details.roomNumber);
    const start = (store: string) => client.startFlow(roomFlow, flowId, details, {
      requestId: fingerprint(details),
      ignoreAlreadyStarted: true, // same details: attach to the existing room
      idReusePolicy: IdReusePolicy.DISALLOW, // different details: refused below
      attributes: initialAttributes(details),
      configOverride: store ? { attributeStoreNames: [store] } : undefined,
    });
    try {
      try {
        await start(storeInUse);
      } catch (error) {
        // A server without the configured Attribute Store (no PostgreSQL wired up) refuses the start.
        // Keep the rooms working and say loudly that room_states is not being fed.
        if (storeInUse && /unknown Attribute Store/i.test(String((error as Error)?.message))) {
          console.warn(`WARNING: Dex server has no Attribute Store "${storeInUse}"; rooms start without the room_states projection`);
          storeInUse = "";
          await start("");
        } else throw error;
      }
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) {
        throw new RoomConflictError(`room ${details.hotelCode}/${details.roomNumber} already exists with different details`);
      }
      throw error;
    }
    // Return once the room record holds its registration number. Key-card setup keeps running.
    try {
      await client.waitForAttributeMatch(flowId, registrationNumber, AttributeMatch.notEqualTo(""), {
        requestTimeoutMs: REGISTRATION_WAIT_MS,
      });
    } catch (error) {
      if (error instanceof RequestTimeoutError || error instanceof LongPollTimeoutError) {
        throw new TryAgainError("room registration is still in progress; repeat the same request");
      }
      throw error;
    }
    const room = await read(details.hotelCode, details.roomNumber);
    if (!room) throw new TryAgainError("room record not readable yet; repeat the same request");
    return room;
  }

  async function updateRoom(hotelCode: string, roomNumber: string, update: RoomUpdate): Promise<RoomSnapshot> {
    const input = { ...update, hotelCode, roomNumber };
    try {
      // A lock conflict means the handler did not run, so a bounded retry with the same request ID is
      // safe. Only when it keeps failing is the person told to try again.
      const requestId = `update:${randomUUID()}`;
      let outcome: UpdateOutcome | undefined;
      for (let attempt = 0; ; attempt++) {
        try {
          outcome = await client.invokeRPCWithOptions(roomFlow.updateRoom, roomFlowId(hotelCode, roomNumber), input, { requestId });
          break;
        } catch (error) {
          if (!(error instanceof RpcLockConflictError) || attempt >= 8) throw error;
          await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** Math.min(attempt, 4) * (0.5 + Math.random())));
        }
      }
      if (!outcome) throw new TryAgainError("room is busy; try again");
      if (outcome.applied) return outcome.room;
      if (outcome.reason === "invalid") throw new InvalidRequestError(outcome.detail);
      throw new TryAgainError(`${outcome.detail}; try again`);
    } catch (error) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        throw new RoomNotFoundError(`room ${hotelCode}/${roomNumber} is not registered`);
      }
      if (error instanceof RpcLockConflictError || error instanceof RequestTimeoutError) {
        throw new TryAgainError("room is being changed by someone else; try again");
      }
      throw error;
    }
  }

  async function watchRoom(hotelCode: string, roomNumber: string, afterVersion: number, timeoutMs = 25_000) {
    const flowId = roomFlowId(hotelCode, roomNumber);
    let changed = true;
    try {
      await client.waitForAttributeMatch(flowId, version, AttributeMatch.greaterThan(BigInt(afterVersion)), {
        requestTimeoutMs: timeoutMs,
      });
    } catch (error) {
      if (error instanceof RequestTimeoutError || error instanceof LongPollTimeoutError) changed = false;
      else if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        throw new RoomNotFoundError(`room ${hotelCode}/${roomNumber} is not registered`);
      } else throw error;
    }
    const room = await read(hotelCode, roomNumber);
    if (!room) throw new RoomNotFoundError(`room ${hotelCode}/${roomNumber} is not registered`);
    // The wait only guarantees version > afterVersion at match time; the read is at least as new.
    return { room, changed: changed && room.version > afterVersion };
  }

  async function subscribeRoom(hotelCode: string, roomNumber: string, onRoom: (room: RoomSnapshot) => void, signal: AbortSignal) {
    let room = await read(hotelCode, roomNumber);
    if (!room) throw new RoomNotFoundError(`room ${hotelCode}/${roomNumber} is not registered`);
    onRoom(room);
    while (!signal.aborted) {
      try {
        const next = await watchRoom(hotelCode, roomNumber, room.version, 20_000);
        if (next.changed) { room = next.room; onRoom(room); }
      } catch (error) {
        if (error instanceof RoomNotFoundError) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000)); // transient; re-read on next loop
        const fresh = await read(hotelCode, roomNumber).catch(() => null);
        if (fresh && fresh.version !== room.version) { room = fresh; onRoom(room); }
      }
    }
  }

  const set = (status: RoomStatus) => (h: string, r: string) => updateRoom(h, r, { status });
  return {
    registerRoom,
    getRoom: read,
    updateRoom,
    checkIn: set("occupied"),
    checkOut: set("needs_cleaning"),
    markCleaned: set("clean_vacant"),
    markNeedsCleaning: set("needs_cleaning"),
    setOutOfOrder: set("out_of_order"),
    setRateClass: (h, r, rateClass) => updateRoom(h, r, { rateClass }),
    setHousekeepingNotes: (h, r, housekeepingNotes) => updateRoom(h, r, { housekeepingNotes }),
    watchRoom,
    subscribeRoom,
    async stop() {
      await worker.close();
      await client.close();
      blobCache.close();
      await rm(cacheDirectory, { recursive: true, force: true });
    },
  };
}


