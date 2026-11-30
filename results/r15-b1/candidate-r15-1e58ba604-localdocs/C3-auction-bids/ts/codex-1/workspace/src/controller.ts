import { randomUUID } from "node:crypto"
import { setTimeout } from "node:timers/promises"
import {
  Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy,
  InitialAttribute, Registry, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex"
import { AuctionFlow, PAGE_SIZE, RETAINED_BIDS, auctionState, bidSlot,
  initialAuctionState, retainedBids, statusAt, validateBid } from "./auction.js"
import type { AuctionStatus, Bid, BidInput, BidResult, CloseResult } from "./auction.js"

export interface BidPage {
  bids: Bid[]
  nextCursor: number | null
}

export class AuctionController {
  public constructor(private readonly client: Client, private readonly flow: AuctionFlow) {}

  public async start(lotId: string): Promise<{ lotId: string; runId: string }> {
    if (!lotId.trim()) throw new TypeError("A lot ID is required.")
    const runId = await this.client.startFlow(this.flow, lotId, undefined, {
      idReusePolicy: IdReusePolicy.DISALLOW,
      attributes: [InitialAttribute.of(auctionState, initialAuctionState(Date.now(), this.flow.inactivityMs))],
    })
    return { lotId, runId }
  }

  public async placeBid(lotId: string, input: BidInput, requestId: string = randomUUID()): Promise<BidResult> {
    const valid = validateBid(input)
    if (typeof valid === "string") {
      return { accepted: false, reason: "invalid", message: valid }
    }
    try {
      return await this.retryLockConflict(() =>
        this.client.invokeRPCWithOptions(this.flow.placeBid, lotId, valid, { requestId }),
      )
    } catch (error) {
      const status = await this.readAfterCloseRace(lotId, error)
      return { accepted: false, reason: "ended", end: status.end }
    }
  }

  public async closeAuction(lotId: string, note: string, requestId: string = randomUUID()): Promise<CloseResult> {
    if (typeof note !== "string") throw new TypeError("A closing note is required.")
    try {
      return await this.retryLockConflict(() =>
        this.client.invokeRPCWithOptions(this.flow.closeAuction, lotId, { note }, { requestId }),
      )
    } catch (error) {
      const status = await this.readAfterCloseRace(lotId, error)
      return { closed: false, end: status.end }
    }
  }

  public async getStatus(lotId: string): Promise<AuctionStatus> {
    const [state] = await this.client.getAttributes(lotId, auctionState)
    if (!state) throw new Error(`Lot ${lotId} is missing its auction state.`)
    return statusAt(state, Date.now())
  }

  // The cursor is the highest sequence to include on the next page.
  public async listBids(lotId: string, cursor?: number): Promise<BidPage> {
    if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 1)) {
      throw new RangeError("Use a positive integer bid cursor.")
    }
    const high = cursor ?? (await this.getStatus(lotId)).totalAccepted
    if (high === 0) return { bids: [], nextCursor: null }
    const sequences = Array.from(
      { length: Math.min(PAGE_SIZE, high) },
      (_, index) => high - index,
    )
    const [state, ...records] = await this.client.getAttributes(
      lotId, auctionState, ...sequences.map((sequence) => retainedBids.instance(bidSlot(sequence))),
    )
    if (!state) throw new Error(`Lot ${lotId} is missing its auction state.`)
    if (high > state.lastSequence) throw new RangeError("The cursor is ahead of this lot's bids.")
    const floor = Math.max(1, state.lastSequence - RETAINED_BIDS + 1)
    const bids: Bid[] = []
    for (const [index, sequence] of sequences.entries()) {
      if (sequence < floor) break
      const bid = records[index]
      if (bid?.sequence !== sequence) {
        throw new Error(`Lot ${lotId} is missing retained bid ${sequence}.`)
      }
      bids.push(bid)
    }
    const next = high - PAGE_SIZE
    return { bids, nextCursor: next >= floor ? next : null }
  }

  private async readAfterCloseRace(lotId: string, error: unknown): Promise<Extract<AuctionStatus, { status: "ended" }>> {
    if (!(error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError)) {
      throw error
    }
    const status = await this.getStatus(lotId)
    if (status.status === "ended") return status
    throw error
  }

  private async retryLockConflict<T>(invoke: () => Promise<T>): Promise<T> {
    let delayMs = 5
    while (true) {
      try {
        return await invoke()
      } catch (error) {
        if (!(error instanceof RpcLockConflictError)) throw error
      }
      await setTimeout(delayMs + Math.random() * delayMs)
      delayMs = Math.min(delayMs * 2, 50)
    }
  }
}

export async function openAuctionApplication(serverAddress: string, cacheDirectory: string) {
  const flow = new AuctionFlow()
  const registry = new Registry([flow])
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 * 1024 * 1024 })
  const client = new Client(registry, cache, { serverAddress })
  const worker = new Worker(registry, cache, { serverAddress })

  async function stop() {
    try {
      await worker.close()
    } finally {
      try {
        await client.close()
      } finally {
        cache.close()
      }
    }
  }

  try {
    await worker.start()
    await worker.waitPullRegistered({ timeoutMs: 30_000 })
  } catch (error) {
    await stop()
    throw error
  }
  return { controller: new AuctionController(client, flow), stop }
}
