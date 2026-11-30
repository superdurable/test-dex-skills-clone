import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttributeMatch, Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, InitialAttribute, Registry, RequestTimeoutError, RpcLockConflictError, Worker,
  openBlobCache, type StartFlowOptions,
} from "@superdurable/dex";
import {
  housekeepingNotes, keyCardEncoderProfile, keyCardLockId, keyCardSetupId, keyCardState, lastCleanedAt,
  rateClass, registrationNumber, registrationState, roomFlowId, status, STATUSES, version,
  type ChangeOutcome, type RoomChange, type RoomDetails, type RoomStatus, type RoomView,
} from "./model.js";
import { RoomFlow } from "./room-flow.js";
import { Services } from "./services.js";

export interface AppConfig {
  readonly dexAddress: string;
  readonly servicesUrl: string;
  /** Attribute Store (PostgreSQL) name configured on the Dex server; "" disables the SQL projection. */
  readonly attributeStore: string;
  readonly registerWaitMs: number;
}

export function configFromEnv(): AppConfig {
  const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return {
    dexAddress: process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801",
    servicesUrl,
    attributeStore: process.env.ROOM_ATTRIBUTE_STORE ?? "room_states",
    registerWaitMs: Number(process.env.REGISTER_WAIT_MS ?? 30_000),
  };
}

/** Business-level errors the controller maps to HTTP statuses. */
export class RoomConflictError extends Error {}      // registering an existing room with other details
export class TryAgainError extends Error {}          // change could not be applied; person should retry
export class RoomNotFoundError extends Error {}
export class InvalidRequestError extends Error {}
export class RegistrationPendingError extends Error {} // saved but PMS number not yet obtained

const CODE = /^[A-Za-z0-9._-]{1,32}$/;

export function normalizeDetails(input: Partial<RoomDetails> & { hotelCode?: unknown; roomNumber?: unknown }): RoomDetails {
  const { hotelCode, roomNumber } = input;
  if (typeof hotelCode !== "string" || !CODE.test(hotelCode)) throw new InvalidRequestError("hotelCode must be 1-32 of A-Z a-z 0-9 . _ -");
  if (typeof roomNumber !== "string" || !CODE.test(roomNumber)) throw new InvalidRequestError("roomNumber must be 1-32 of A-Z a-z 0-9 . _ -");
  const rate = input.rateClass;
  if (typeof rate !== "string" || rate.trim() === "") throw new InvalidRequestError("rateClass is required");
  const st = (input.status ?? "clean_vacant") as RoomStatus;
  if (!(STATUSES as readonly string[]).includes(st)) throw new InvalidRequestError(`status must be one of ${STATUSES.join(", ")}`);
  const notes = input.housekeepingNotes ?? "";
  const cleaned = input.lastCleanedAt ?? "";
  if (typeof notes !== "string" || typeof cleaned !== "string") throw new InvalidRequestError("notes and lastCleanedAt must be strings");
  if (cleaned !== "" && Number.isNaN(Date.parse(cleaned))) throw new InvalidRequestError("lastCleanedAt must be a timestamp");
  return { hotelCode, roomNumber, rateClass: rate.trim(), status: st, housekeepingNotes: notes, lastCleanedAt: cleaned };
}

/** The start's request ID is derived from the complete details: same details => same start. */
const detailsRequestId = (d: RoomDetails) =>
  `register:${createHash("sha256").update(JSON.stringify([d.hotelCode, d.roomNumber, d.rateClass, d.status, d.housekeepingNotes, d.lastCleanedAt])).digest("hex")}`;

export class RoomApp {
  private constructor(
    private readonly config: AppConfig,
    private readonly flow: RoomFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly closeBlobCache: () => void,
  ) {}

  public static async start(config: AppConfig): Promise<RoomApp> {
    const flow = new RoomFlow(new Services(config.servicesUrl));
    const registry = new Registry([flow]);
    const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "rooms-blob-"));
    const blobCache = openBlobCache({ directory: dir, maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress: config.dexAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (e) {
      await worker.close();
      blobCache.close();
      throw e;
    }
    const client = new Client(registry, blobCache, { serverAddress: config.dexAddress });
    return new RoomApp(config, flow, client, worker, () => blobCache.close());
  }

  public async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.closeBlobCache();
  }

  /**
   * Register a room. Returns once the room is saved with its PMS registration number; key-card
   * setup continues in the background and is added to the room when ready.
   */
  public async registerRoom(input: Partial<RoomDetails>): Promise<{ room: RoomView; created: boolean }> {
    const details = normalizeDetails(input);
    const flowId = roomFlowId(details.hotelCode, details.roomNumber);
    const options: StartFlowOptions = {
      requestId: detailsRequestId(details),
      ignoreAlreadyStarted: true,
      attributes: [
        InitialAttribute.of(status, details.status),
        InitialAttribute.of(rateClass, details.rateClass),
        InitialAttribute.of(housekeepingNotes, details.housekeepingNotes),
        InitialAttribute.of(lastCleanedAt, details.lastCleanedAt),
        InitialAttribute.of(registrationState, "pending"),
        InitialAttribute.of(keyCardState, "pending"),
        InitialAttribute.of(version, 0n),
      ],
      ...(this.config.attributeStore ? { configOverride: { attributeStoreNames: [this.config.attributeStore] } } : {}),
    };
    try {
      await this.startRoomFlow(flowId, details, options);
    } catch (e) {
      if (e instanceof FlowAlreadyStartedError) {
        throw new RoomConflictError(`room ${details.hotelCode}/${details.roomNumber} already exists with different details`);
      }
      throw e;
    }
    // Wait for the room record to carry its registration number.
    try {
      await this.client.waitForAttributeMatch(flowId, registrationState, AttributeMatch.equalTo("registered"),
        { requestTimeoutMs: this.config.registerWaitMs });
    } catch (e) {
      if (e instanceof RequestTimeoutError) {
        throw new RegistrationPendingError("room is saved but the registration number is not available yet; repeat the same request");
      }
      throw e;
    }
    const room = await this.getRoom(details.hotelCode, details.roomNumber);
    if (!room) throw new RoomNotFoundError("room vanished");
    return { room, created: true };
  }

  private async startRoomFlow(flowId: string, details: RoomDetails, options: StartFlowOptions): Promise<void> {
    try {
      await this.client.startFlow(this.flow, flowId, details, options);
    } catch (e) {
      const unknownStore = e instanceof Error && /unknown Attribute Store/i.test(`${e.message} ${(e as { detail?: string }).detail ?? ""}`);
      if (!unknownStore || !this.config.attributeStore || process.env.ROOM_ATTRIBUTE_STORE_REQUIRED === "1") throw e;
      // The Dex server has no PostgreSQL store named like this (e.g. a plain local dev server).
      // Rooms still work; only the room_states projection is missing. Configure the store to enable it.
      console.warn(`WARNING: Attribute Store "${this.config.attributeStore}" is not configured on the Dex server; room ${flowId} is NOT projected to SQL`);
      const { configOverride: _drop, ...withoutStore } = options;
      await this.client.startFlow(this.flow, flowId, details, withoutStore);
    }
  }

  /** Apply one change. Throws TryAgainError when it could not be applied. */
  public async changeRoom(hotelCode: string, roomNumber: string, change: RoomChange, requestId?: string): Promise<ChangeOutcome> {
    const flowId = roomFlowId(hotelCode, roomNumber);
    let outcome: ChangeOutcome;
    try {
      outcome = await this.client.invokeRPCWithOptions(this.flow.changeRoom, flowId, change, requestId ? { requestId } : {});
    } catch (e) {
      if (e instanceof RpcLockConflictError) throw new TryAgainError("someone else is changing this room right now; try again");
      if (e instanceof FlowNotFoundError || e instanceof FlowNotActiveOrNotFoundError) throw new RoomNotFoundError("no such room");
      if (e instanceof FlowClosingError) throw new TryAgainError("room is busy; try again");
      throw new TryAgainError(`change could not be confirmed (${e instanceof Error ? e.message : String(e)}); try again`);
    }
    if (!outcome.ok && outcome.reason === "stale") throw new TryAgainError(outcome.detail);
    return outcome;
  }

  /** One consistent snapshot of the room, or null when no such room. */
  public async getRoom(hotelCode: string, roomNumber: string): Promise<RoomView | null> {
    const flowId = roomFlowId(hotelCode, roomNumber);
    try {
      const [st, rate, notes, cleaned, regState, regNo, kcState, kcSetup, kcLock, kcEnc, ver] = await this.client.getAttributes(
        flowId, status, rateClass, housekeepingNotes, lastCleanedAt, registrationState, registrationNumber,
        keyCardState, keyCardSetupId, keyCardLockId, keyCardEncoderProfile, version);
      return {
        hotelCode, roomNumber,
        status: st ?? "", rateClass: rate ?? "", housekeepingNotes: notes ?? "", lastCleanedAt: cleaned ?? "",
        registrationState: regState ?? "pending", registrationNumber: regNo ?? "",
        keyCardState: kcState ?? "pending",
        keyCard: kcState === "ready" ? { setupId: kcSetup ?? "", lockId: kcLock ?? "", encoderProfile: kcEnc ?? "" } : null,
        version: Number(ver ?? 0n),
      };
    } catch (e) {
      if (e instanceof FlowNotFoundError || e instanceof FlowNotActiveOrNotFoundError) return null;
      throw e;
    }
  }

  /**
   * Front-desk refresh: resolves with the room as soon as its version is above `afterVersion`
   * (immediately if it already is). `null` snapshot of unchanged state after `timeoutMs`;
   * the caller simply asks again with the version it holds. Versions only move forward, so a
   * screen that always re-asks with its last version can never stay on an old state.
   */
  public async watchRoom(hotelCode: string, roomNumber: string, afterVersion: number, timeoutMs = 25_000): Promise<{ changed: boolean; room: RoomView } | null> {
    const flowId = roomFlowId(hotelCode, roomNumber);
    let changed = true;
    try {
      await this.client.waitForAttributeMatch(flowId, version, AttributeMatch.greaterThan(BigInt(afterVersion)), { requestTimeoutMs: timeoutMs });
    } catch (e) {
      if (e instanceof RequestTimeoutError) changed = false;
      else if (e instanceof FlowNotFoundError || e instanceof FlowNotActiveOrNotFoundError) return null;
      else throw e;
    }
    const room = await this.getRoom(hotelCode, roomNumber);
    return room ? { changed: changed || room.version > afterVersion, room } : null;
  }
}
