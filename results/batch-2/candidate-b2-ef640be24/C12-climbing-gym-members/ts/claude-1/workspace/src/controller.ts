import {
  Client,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  Registry,
  RpcLockConflictError,
  Worker,
  openBlobCache,
  type BlobCache,
} from "@superdurable/dex";
import {
  GymFlow,
  logChunks,
  logState,
  memberBucket,
  members,
  resolvePageToken,
  canonicalCardNumber,
  type CheckInPage,
  type CheckInResult,
  type Member,
  type MemberInput,
  type MemberPatch,
  type MemberResult,
} from "./gym-flow.js";

export type Closed = { readonly status: "gymClosed" };
const flowIdOf = (gymId: string) => `gym-${gymId.trim().toLowerCase()}`;
const LOCK_RETRIES = 6;

/** Minimal controller: starts the gym process, triggers every user action, reads state. */
export class GymController {
  private constructor(
    private readonly flow: GymFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly blobCache: BlobCache,
    private readonly now: () => string,
  ) {}

  /** `now` stands in for the front-desk clock; it is passed to the Flow as data. */
  public static async start(serverAddress: string, blobCacheDirectory: string, now: () => string): Promise<GymController> {
    const flow = new GymFlow();
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    return new GymController(flow, new Client(registry, blobCache, { serverAddress }), worker, blobCache, now);
  }

  public async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.blobCache.close();
  }

  // ---- gym lifecycle

  /** The gym joins the chain. Repeating the call for the same gym is harmless. */
  public async joinChain(gymId: string, name: string): Promise<void> {
    await this.client.startFlow(this.flow, flowIdOf(gymId), { gymId, name, leaving: false }, {
      requestId: `join-${flowIdOf(gymId)}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
  }

  /** The gym leaves the chain: directory and log close together. */
  public async leaveChain(gymId: string, reason: string): Promise<"left" | "alreadyGone"> {
    try {
      await this.client.invokeRPC(this.flow.leaveChain, flowIdOf(gymId), reason);
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError) return "alreadyGone";
      throw error;
    }
    await this.client.waitForFlow(flowIdOf(gymId), 60_000);
    return "left";
  }

  public async gymStatus(gymId: string): Promise<string> {
    try {
      return (await this.client.describeFlow(flowIdOf(gymId))).status;
    } catch (error) {
      if (error instanceof FlowNotFoundError) return "unknown";
      throw error;
    }
  }

  // ---- member directory (lock and load only the member's partition)

  public registerMember(gymId: string, input: MemberInput): Promise<MemberResult | Closed> {
    return this.memberCall(gymId, input.cardNumber, (flowId, options) =>
      this.client.invokeRPCWithOptions(this.flow.registerMember, flowId, input, options));
  }

  public updateMember(gymId: string, patch: MemberPatch): Promise<MemberResult | Closed> {
    return this.memberCall(gymId, patch.cardNumber, (flowId, options) =>
      this.client.invokeRPCWithOptions(this.flow.updateMember, flowId, patch, options));
  }

  public async getMember(gymId: string, cardNumber: string): Promise<Member | undefined | Closed> {
    const card = canonicalCardNumber(cardNumber);
    try {
      if (!(await this.isOpen(gymId))) return { status: "gymClosed" };
      const [bucket] = await this.client.getAttributes(flowIdOf(gymId), members.instance(memberBucket(card)));
      return bucket?.[card];
    } catch (error) {
      if (error instanceof FlowNotFoundError) return { status: "gymClosed" };
      throw error;
    }
  }

  /** A closed gym keeps no readable directory or log, even while Dex still retains the closed run. */
  private async isOpen(gymId: string): Promise<boolean> {
    return (await this.client.describeFlow(flowIdOf(gymId))).status === "running";
  }

  private async memberCall<T>(
    gymId: string,
    cardNumber: string,
    call: (flowId: string, options: { lockAttributeMapInstances: any[]; loadAttributeMapInstances: any[] }) => Promise<T>,
  ): Promise<T | Closed> {
    const bucket = memberBucket(cardNumber);
    const options = { lockAttributeMapInstances: [members.lock(bucket)], loadAttributeMapInstances: [members.load(bucket)] };
    for (let attempt = 0; ; attempt++) {
      try {
        return await call(flowIdOf(gymId), options);
      } catch (error) {
        if (error instanceof FlowNotActiveOrNotFoundError) return { status: "gymClosed" };
        // A lock conflict means the call did not run, so retrying cannot repeat a change.
        if (error instanceof RpcLockConflictError && attempt < LOCK_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
          continue;
        }
        throw error; // still conflicting after the bounded retries: the caller is told to try again
      }
    }
  }

  // ---- check-in log

  public async checkIn(gymId: string, cardNumber: string): Promise<CheckInResult | Closed> {
    try {
      return await this.client.invokeRPC(this.flow.recordCheckIn, flowIdOf(gymId), { cardNumber, at: this.now() });
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError) return { status: "gymClosed" };
      throw error;
    }
  }

  /** Newest first, 100 per page. Start with no token; pass `olderPageToken` for the next page. */
  public async listCheckIns(gymId: string, pageToken = ""): Promise<CheckInPage | Closed> {
    const key = resolvePageToken(pageToken);
    if (key === undefined) return { status: "invalid", entries: [] };
    try {
      if (!(await this.isOpen(gymId))) return { status: "gymClosed" };
      return await this.client.invokeRPCWithOptions(this.flow.getCheckInPage, flowIdOf(gymId), { pageToken }, {
        loadAttributeMapInstances: [logChunks.load(key)],
      });
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError) return { status: "gymClosed" };
      throw error;
    }
  }

  /** Total check-ins logged so far (small singleton read). */
  public async checkInCount(gymId: string): Promise<number> {
    if (!(await this.isOpen(gymId))) return 0;
    const [state] = await this.client.getAttributes(flowIdOf(gymId), logState);
    return state?.nextSequence ?? 0;
  }
}
