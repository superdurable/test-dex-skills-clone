/** A minimal controller: register a room, change it from devices, and refresh a front-desk screen. */

import { createHash } from "node:crypto";

import {
  AttributeMatch,
  Client,
  FlowAlreadyStartedError,
  IdReusePolicy,
  Registry,
  RequestTimeoutError,
  RpcLockConflictError,
  StepExecutionId,
  openBlobCache,
} from "@superdurable/dex";

import {
  HotelRoomFlow,
  ROOM_STATE_STORE,
  type HousekeepingNotesChange,
  type RateClassChange,
  type RoomChangeOutcome,
  type RoomRegistration,
  type RoomState,
  type RoomStatusChange,
} from "./hotel-room-flow.js";
import { FakeKeyCardService } from "./key-card-service.js";
import { FakePropertyManagementSystem } from "./property-management-service.js";

const REGISTER_TIMEOUT_MS = 30_000;
const SCREEN_WAIT_TIMEOUT_MS = 60_000;

export type RegisterRoomResult =
  | { readonly outcome: "registered"; readonly flowId: string; readonly room: RoomState }
  | { readonly outcome: "refused"; readonly reason: string };

export type ScreenRefresh =
  | { readonly changed: true; readonly room: RoomState }
  | { readonly changed: false };

export class HotelRoomController {
  public constructor(
    private readonly client: Client,
    private readonly flow: HotelRoomFlow,
  ) {}

  /** Registers a room and returns once its record and registration number are saved; key cards follow later. */
  public async registerRoom(registration: RoomRegistration): Promise<RegisterRoomResult> {
    if (!isRoomIdentifier(registration.hotelCode) || !isRoomIdentifier(registration.roomNumber)) {
      return { outcome: "refused", reason: "hotel code and room number may contain only letters and digits" };
    }
    const flowId = roomFlowId(registration.hotelCode, registration.roomNumber);
    try {
      await this.client.startFlow(this.flow, flowId, registration, {
        requestId: registrationRequestId(registration),
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        configOverride: { attributeStoreNames: [ROOM_STATE_STORE] },
      });
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) {
        return { outcome: "refused", reason: "this room is already registered with different details" };
      }
      throw error;
    }
    // A repeated identical registration attaches to the existing run and waits for the same Step.
    await this.client.waitForStepCompletion(flowId, StepExecutionId.of("SaveRoomRecord"), {
      requestTimeoutMs: REGISTER_TIMEOUT_MS,
    });
    const room = await this.client.invokeRPC(this.flow.describeRoom, flowId);
    return { outcome: "registered", flowId, room };
  }

  public async changeRoomStatus(
    hotelCode: string,
    roomNumber: string,
    change: RoomStatusChange,
  ): Promise<RoomChangeOutcome> {
    return this.applyRoomChange(() =>
      this.client.invokeRPC(this.flow.updateRoomStatus, roomFlowId(hotelCode, roomNumber), change));
  }

  public async changeHousekeepingNotes(
    hotelCode: string,
    roomNumber: string,
    change: HousekeepingNotesChange,
  ): Promise<RoomChangeOutcome> {
    return this.applyRoomChange(() =>
      this.client.invokeRPC(this.flow.updateHousekeepingNotes, roomFlowId(hotelCode, roomNumber), change));
  }

  public async changeRateClass(
    hotelCode: string,
    roomNumber: string,
    change: RateClassChange,
  ): Promise<RoomChangeOutcome> {
    return this.applyRoomChange(() =>
      this.client.invokeRPC(this.flow.updateRateClass, roomFlowId(hotelCode, roomNumber), change));
  }

  /** Waits until the room changes after the revision the screen shows, then reads the room. */
  public async watchRoom(
    hotelCode: string,
    roomNumber: string,
    lastSeenRevision: number,
  ): Promise<ScreenRefresh> {
    const flowId = roomFlowId(hotelCode, roomNumber);
    try {
      await this.client.waitForAttributeMatch(
        flowId,
        this.flow.revision,
        AttributeMatch.greaterThan(BigInt(lastSeenRevision)),
        { requestTimeoutMs: SCREEN_WAIT_TIMEOUT_MS },
      );
    } catch (error) {
      if (error instanceof RequestTimeoutError) {
        return { changed: false };
      }
      throw error;
    }
    const room = await this.client.invokeRPC(this.flow.describeRoom, flowId);
    return { changed: true, room };
  }

  public async readRoom(hotelCode: string, roomNumber: string): Promise<RoomState> {
    return this.client.invokeRPC(this.flow.describeRoom, roomFlowId(hotelCode, roomNumber));
  }

  private async applyRoomChange(invoke: () => Promise<RoomChangeOutcome>): Promise<RoomChangeOutcome> {
    try {
      return await invoke();
    } catch (error) {
      if (error instanceof RpcLockConflictError) {
        return { applied: false, reason: "someone else is changing this room right now; try again" };
      }
      throw error;
    }
  }
}

const ROOM_IDENTIFIER = /^[A-Za-z0-9]+$/;

/** Letters and digits only, so "-" in the Flow ID and the rowKey separates exactly two parts. */
export function isRoomIdentifier(value: string): boolean {
  return ROOM_IDENTIFIER.test(value);
}

/** One Flow per room; the identifiers cannot contain "-", so two rooms never share a Flow ID. */
export function roomFlowId(hotelCode: string, roomNumber: string): string {
  if (!isRoomIdentifier(hotelCode) || !isRoomIdentifier(roomNumber)) {
    throw new RangeError("hotel code and room number may contain only letters and digits");
  }
  return `room-${hotelCode}-${roomNumber}`;
}

/** Hashes every registration field in a fixed order, so only identical details share a Request ID. */
export function registrationRequestId(registration: RoomRegistration): string {
  const canonical = JSON.stringify([
    registration.hotelCode,
    registration.roomNumber,
    registration.status,
    registration.rateClass,
    registration.housekeepingNotes,
    registration.lastCleanedAt,
  ]);
  return `register-room-${createHash("sha256").update(canonical).digest("hex")}`;
}

export function newHotelRoomController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): HotelRoomController {
  const flow = new HotelRoomFlow(new FakePropertyManagementSystem(), new FakeKeyCardService());
  const cache = openBlobCache({ directory: ".dex-blob-cache/hotel-room", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new HotelRoomController(client, flow);
}

/** Exercises every user action once against a running Dex Server and Worker. */
export async function runFrontDeskScenario(controller: HotelRoomController): Promise<void> {
  const registration: RoomRegistration = {
    hotelCode: "LIS01",
    roomNumber: "412",
    status: "cleanAndVacant",
    rateClass: "deluxe-king",
    housekeepingNotes: "extra pillows on request",
    lastCleanedAt: "2026-11-24T09:30:00Z",
  };
  const registered = await controller.registerRoom(registration);
  console.log("register:", registered);
  console.log("register again, same details:", await controller.registerRoom(registration));
  console.log("register again, other details:", await controller.registerRoom({ ...registration, rateClass: "standard" }));
  if (registered.outcome !== "registered") {
    return;
  }

  const screen = controller.watchRoom("LIS01", "412", registered.room.revision);
  console.log("front desk:", await controller.changeRoomStatus("LIS01", "412", { status: "occupied" }));
  console.log("housekeeper:", await controller.changeHousekeepingNotes("LIS01", "412", {
    housekeepingNotes: "guest asked for late check-out",
  }));
  console.log("revenue manager:", await controller.changeRateClass("LIS01", "412", { rateClass: "deluxe-king-flex" }));
  console.log("housekeeper:", await controller.changeRoomStatus("LIS01", "412", {
    status: "cleanAndVacant",
    cleanedAt: "2026-11-25T11:05:00Z",
  }));
  console.log("screen refresh:", await screen);
  console.log("room now:", await controller.readRoom("LIS01", "412"));
}
