/** A minimal controller: open and close a gym, manage members, record and page check-ins. */

import {
  Client,
  InitialAttribute,
  Registry,
  RpcLockConflictError,
  StopType,
  openBlobCache,
} from "@superdurable/dex";

import {
  CURRENT_CHECK_IN_CHUNK,
  cardPartition,
  climbingGymFlow,
  validateCheckInPageToken,
  type CheckIn,
  type CheckInPage,
  type GymMember,
  type GymMemberChange,
} from "./climbing-gym-flow.js";

const LOCK_CONFLICT_ATTEMPTS = 3;
const LOCK_CONFLICT_BACKOFF_MS = 200;

export class TryAgainError extends Error {}

export class ClimbingGymController {
  public constructor(private readonly client: Client) {}

  /** Opens the gym's directory and log when it joins the chain; the run has no Flow timeout. */
  public async openGym(gymId: string): Promise<string> {
    const flowId = gymFlowId(gymId);
    await this.client.startFlow(climbingGymFlow, flowId, undefined, {
      // A retried open of the same gym returns the run it started.
      ignoreAlreadyStarted: true,
      requestId: `open-gym-${gymId}`,
      attributes: [
        InitialAttribute.of(climbingGymFlow.checkInLogState, { nextSequence: 1, newestArchivedChunkToken: "" }),
        InitialAttribute.mapValue(climbingGymFlow.checkInChunks, CURRENT_CHECK_IN_CHUNK, { checkIns: [] }),
      ],
    });
    return flowId;
  }

  /** Closes the gym's directory and log as one unit when it leaves the chain. */
  public async closeGym(gymId: string): Promise<void> {
    await this.client.stopFlow(gymFlowId(gymId), { type: StopType.GRACEFUL_COMPLETE });
  }

  /** Registers a member, or replaces the record; locks only the card's partition. */
  public async registerMember(gymId: string, member: GymMember): Promise<GymMember> {
    const { partitionName } = cardPartition(member.cardNumber);
    const members = climbingGymFlow.membersByCardPartition;
    return retryOnLockConflict(() =>
      this.client.invokeRPCWithOptions(climbingGymFlow.upsertMember, gymFlowId(gymId), member, {
        lockAttributeMapInstances: [members.lock(partitionName)],
        loadAttributeMapInstances: [members.load(partitionName)],
      }),
    );
  }

  /** Changes some fields of one member; locks only the card's partition. */
  public async updateMember(gymId: string, change: GymMemberChange): Promise<GymMember> {
    const { partitionName } = cardPartition(change.cardNumber);
    const members = climbingGymFlow.membersByCardPartition;
    return retryOnLockConflict(() =>
      this.client.invokeRPCWithOptions(climbingGymFlow.updateMember, gymFlowId(gymId), change, {
        lockAttributeMapInstances: [members.lock(partitionName)],
        loadAttributeMapInstances: [members.load(partitionName)],
      }),
    );
  }

  /** Looks a member up by card number, loading only that card's partition. */
  public async findMember(gymId: string, cardNumber: string): Promise<GymMember> {
    const { partitionName } = cardPartition(cardNumber);
    return this.client.invokeRPCWithOptions(climbingGymFlow.getMemberByCard, gymFlowId(gymId), cardNumber, {
      loadAttributeMapInstances: [climbingGymFlow.membersByCardPartition.load(partitionName)],
    });
  }

  /** Adds one check-in with the time the front desk recorded. */
  public async checkIn(gymId: string, cardNumber: string, checkedInAtMillis: number): Promise<CheckIn> {
    return retryOnLockConflict(() =>
      this.client.invokeRPC(climbingGymFlow.recordCheckIn, gymFlowId(gymId), { cardNumber, checkedInAtMillis }),
    );
  }

  /** Reads one page of the log, newest first; pass "" for the newest page. */
  public async readCheckInPage(gymId: string, pageToken: string): Promise<CheckInPage> {
    const token = validateCheckInPageToken(pageToken);
    return this.client.invokeRPCWithOptions(climbingGymFlow.getCheckInPage, gymFlowId(gymId), { pageToken: token }, {
      loadAttributeMapInstances: [climbingGymFlow.checkInChunks.load(token)],
    });
  }
}

export function gymFlowId(gymId: string): string {
  return `gym-${gymId}`;
}

/** Retries an idempotent write a few times; then the desk is told to try again. */
async function retryOnLockConflict<T>(invoke: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await invoke();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError)) {
        throw error;
      }
      if (attempt >= LOCK_CONFLICT_ATTEMPTS) {
        throw new TryAgainError("another desk is changing this record; try again");
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_CONFLICT_BACKOFF_MS * attempt));
    }
  }
}

export function newClimbingGymController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): ClimbingGymController {
  const cache = openBlobCache({ directory: ".dex-blob-cache/climbing-gym", maxBytes: 1 << 28 });
  const client = new Client(new Registry([climbingGymFlow]), cache, { serverAddress });
  return new ClimbingGymController(client);
}

/** Walks through every desk action once against a running Dex server. */
export async function runClimbingGymDemo(controller: ClimbingGymController): Promise<void> {
  const gymId = "boulder-north";
  await controller.openGym(gymId);
  await controller.registerMember(gymId, {
    cardNumber: " abc-12345",
    fullName: "Mira Hollis",
    membershipTier: "monthly",
    waiverSignedDate: "2026-03-14",
    belayCertified: false,
  });
  await controller.updateMember(gymId, { cardNumber: "ABC-12345", belayCertified: true });
  console.log(await controller.findMember(gymId, "Abc-12345 "));
  await controller.checkIn(gymId, "abc-12345", 1_790_000_000_000);
  const newest = await controller.readCheckInPage(gymId, "");
  console.log(newest.checkIns);
  if (newest.olderPageToken !== "") {
    console.log(await controller.readCheckInPage(gymId, newest.olderPageToken));
  }
  await controller.closeGym(gymId);
}
