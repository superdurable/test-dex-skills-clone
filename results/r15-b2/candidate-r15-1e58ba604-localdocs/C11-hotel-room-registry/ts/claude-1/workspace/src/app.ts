import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  Client, FlowAlreadyStartedError, IdReusePolicy, InitialAttribute, Registry, Worker, AttributeMatch, openBlobCache,
} from "@superdurable/dex";
import {
  RoomFlow, ROOM_STATUSES, roomFlowId, hotelCode, roomNumber, status, rateClass, housekeepingNotes, lastCleanedAt,
  registrationNumber, keySetupId, keyLockId, keyEncoderProfile, revision,
  type RoomChange, type RoomDetails, type RoomView, type RoomStatus,
} from "./room-flow.js";

export class RoomConflictError extends Error {}
export class RoomBusyError extends Error {}
export class RoomNotFoundError extends Error {}
export class InvalidRequestError extends Error {}

// Name of the Attribute Store configured on the Dex Server (dex/attribute-store.yaml). Empty disables projection.
export const ATTRIBUTE_STORE_NAME = process.env.ATTRIBUTE_STORE_NAME ?? "revenue";

export async function startApplication(serverAddress: string) {
  const roomFlow = new RoomFlow();
  const registry = new Registry([roomFlow]);
  const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "rooms-cache-")), maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (e) {
    await worker.close(); blobCache.close(); throw e;
  }
  const client = new Client(registry, blobCache, { serverAddress });
  const app = new RoomApplication(roomFlow, client);
  return { app, stop: async () => { await worker.close(); await client.close(); blobCache.close(); } };
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || v.trim() === "") throw new InvalidRequestError(`${name} is required`);
  return v;
};

export class RoomApplication {
  constructor(private readonly flow: RoomFlow, private readonly client: Client) {}

  /** Normalise a register request into the full details; the details define the request identity. */
  private normalise(input: Partial<RoomDetails>): RoomDetails {
    const st = (input.status ?? "clean_vacant") as RoomStatus;
    if (!ROOM_STATUSES.includes(st)) throw new InvalidRequestError(`status must be one of ${ROOM_STATUSES.join(", ")}`);
    return {
      hotelCode: str(input.hotelCode, "hotelCode"), roomNumber: str(input.roomNumber, "roomNumber"), status: st,
      rateClass: str(input.rateClass, "rateClass"), housekeepingNotes: input.housekeepingNotes ?? "",
      lastCleanedAt: input.lastCleanedAt ?? "",
    };
  }

  /**
   * Registers a room. Returns once the record with its registration number is saved; key cards are set up
   * afterwards by the Flow. Same details again returns the existing room; different details are refused.
   */
  async registerRoom(input: Partial<RoomDetails>): Promise<RoomView> {
    const d = this.normalise(input);
    const flowId = roomFlowId(d.hotelCode, d.roomNumber);
    // Request ID derived from the complete details: a repeat of the same registration attaches to the same run.
    const requestId = "register:" + createHash("sha256").update(JSON.stringify([
      d.hotelCode, d.roomNumber, d.status, d.rateClass, d.housekeepingNotes, d.lastCleanedAt])).digest("hex");
    try {
      await this.client.startFlow(this.flow, flowId, d, {
        requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW,
        configOverride: { attributeStoreNames: ATTRIBUTE_STORE_NAME ? [ATTRIBUTE_STORE_NAME] : [] },
        attributes: [
          InitialAttribute.of(hotelCode, d.hotelCode), InitialAttribute.of(roomNumber, d.roomNumber),
          InitialAttribute.of(status, d.status), InitialAttribute.of(rateClass, d.rateClass),
          InitialAttribute.of(housekeepingNotes, d.housekeepingNotes), InitialAttribute.of(lastCleanedAt, d.lastCleanedAt),
          InitialAttribute.of(revision, 1),
        ],
      });
    } catch (e) {
      if (e instanceof FlowAlreadyStartedError) {
        throw new RoomConflictError(`room ${d.hotelCode}/${d.roomNumber} is already registered with different details`);
      }
      throw e;
    }
    // The first Step asks the PMS; the record has its number once this attribute is set.
    await this.client.waitForAttributeMatch(flowId, registrationNumber, AttributeMatch.notEqualTo(""), { requestTimeoutMs: 120_000 });
    return this.getRoom(d.hotelCode, d.roomNumber);
  }

  /** Staff change. A person whose change collides with another gets RoomBusyError and must try again. */
  async changeRoom(hotel: string, room: string, change: RoomChange, requestId?: string): Promise<{ revision: number }> {
    if (change.status !== undefined && !ROOM_STATUSES.includes(change.status)) {
      throw new InvalidRequestError(`status must be one of ${ROOM_STATUSES.join(", ")}`);
    }
    const clean: RoomChange = {
      ...(change.status !== undefined && { status: change.status }),
      ...(change.rateClass !== undefined && { rateClass: change.rateClass }),
      ...(change.housekeepingNotes !== undefined && { housekeepingNotes: change.housekeepingNotes }),
      ...(change.lastCleanedAt !== undefined && { lastCleanedAt: change.lastCleanedAt }),
    };
    if (Object.keys(clean).length === 0) throw new InvalidRequestError("no change given");
    try {
      const rev = await this.client.invokeRPCWithOptions(this.flow.changeRoom, roomFlowId(hotel, room), clean,
        requestId ? { requestId } : {});
      return { revision: rev };
    } catch (e) {
      const name = (e as Error)?.constructor?.name ?? "";
      if (name === "RpcLockConflictError") throw new RoomBusyError("room is being changed by someone else; try again");
      if (name === "FlowNotFoundError" || name === "FlowNotActiveOrNotFoundError") throw new RoomNotFoundError("room not found");
      throw e;
    }
  }

  /** One consistent snapshot of the room. */
  async getRoom(hotel: string, room: string): Promise<RoomView> {
    let v;
    try {
      v = await this.client.getAttributes(roomFlowId(hotel, room), hotelCode, roomNumber, status, rateClass,
        housekeepingNotes, lastCleanedAt, registrationNumber, keySetupId, keyLockId, keyEncoderProfile, revision);
    } catch (e) {
      if ((e as Error)?.constructor?.name === "FlowNotFoundError") throw new RoomNotFoundError("room not found");
      throw e;
    }
    const [h, r, st, rc, notes, cleaned, reg, setup, lock, enc, rev] = v;
    return {
      hotelCode: h ?? hotel, roomNumber: r ?? room, status: (st ?? "clean_vacant") as RoomStatus, rateClass: rc ?? "",
      housekeepingNotes: notes ?? "", lastCleanedAt: cleaned ?? "", registrationNumber: reg ?? "", revision: rev ?? 0,
      keyCard: setup ? { setupId: setup, lockId: lock ?? "", encoderProfile: enc ?? "" } : null,
    };
  }

  /**
   * Front-desk feed: yields the room's latest state now, then again after every change. Level-triggered:
   * it waits for revision > the last revision it delivered, so a replaced intermediate state may be skipped
   * but the feed never stays on an old state.
   */
  async *watchRoom(hotel: string, room: string, signal: AbortSignal): AsyncGenerator<RoomView> {
    let last = -1;
    while (!signal.aborted) {
      const view = await this.getRoom(hotel, room);
      if (view.revision > last) { last = view.revision; yield view; }
      try {
        await this.client.waitForAttributeMatch(roomFlowId(hotel, room), revision,
          AttributeMatch.greaterThan(last), { requestTimeoutMs: 30_000 });
      } catch (e) {
        const name = (e as Error)?.constructor?.name ?? "";
        if (name === "FlowNotFoundError") throw new RoomNotFoundError("room not found");
        // timeouts and transient wait errors: just re-read and wait again
        if (signal.aborted) return;
      }
    }
  }
}
