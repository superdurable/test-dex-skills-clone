import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeKeyCardService } from "./key-cards.js";
import {
  RoomConflictError,
  TryAgainError,
  startRoomApplication,
  type RoomApplication,
} from "./room-app.js";
import type { RoomState } from "./room-model.js";

/** Minimal controller: starts the process and exposes every user action and the state read. */
export class RoomController {
  public constructor(private readonly app: RoomApplication) {}

  public static async start(serverAddress: string, keyCards = createFakeKeyCardService()) {
    const dir = mkdtempSync(join(tmpdir(), "rooms-blobs-"));
    return new RoomController(await startRoomApplication(serverAddress, dir, keyCards));
  }

  /** Manager registers a room. */
  public registerRoom(hotelCode: string, roomNumber: string, rateClass: string, housekeepingNotes = "") {
    return this.app.registerRoom({ hotelCode, roomNumber, rateClass, housekeepingNotes });
  }
  /** Front desk: check in/out, out of order, rate class. */
  public changeRoomStatus(hotelCode: string, roomNumber: string, status: RoomState["status"]) {
    return this.app.changeRoom(hotelCode, roomNumber, { status });
  }
  public changeRateClass(hotelCode: string, roomNumber: string, rateClass: string) {
    return this.app.changeRoom(hotelCode, roomNumber, { rateClass });
  }
  /** Housekeeper: notes and cleaned. The device supplies the cleaning time. */
  public updateHousekeepingNotes(hotelCode: string, roomNumber: string, housekeepingNotes: string) {
    return this.app.changeRoom(hotelCode, roomNumber, { housekeepingNotes });
  }
  public markRoomCleaned(hotelCode: string, roomNumber: string, cleanedAt: string) {
    return this.app.changeRoom(hotelCode, roomNumber, { status: "clean_vacant", lastCleanedAt: cleanedAt });
  }
  public getRoom(hotelCode: string, roomNumber: string) {
    return this.app.getRoom(hotelCode, roomNumber);
  }
  /** Front-desk screen: a stream of the room's states. */
  public watchRoom(hotelCode: string, roomNumber: string, signal: AbortSignal) {
    return this.app.watchRoom(hotelCode, roomNumber, signal);
  }
  public stop() {
    return this.app.stop();
  }
}

export { RoomConflictError, TryAgainError };
