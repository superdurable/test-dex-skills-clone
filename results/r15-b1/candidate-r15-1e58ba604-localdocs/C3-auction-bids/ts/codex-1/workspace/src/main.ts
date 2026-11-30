import { once } from "node:events"
import { resolve } from "node:path"
import { openAuctionApplication } from "./controller.js"

const usage = [
  "auction worker",
  "auction start <lot-id>",
  "auction bid <lot-id> <bidder> <amount-usd> [request-id]",
  "auction close <lot-id> <note> [request-id]",
  "auction status <lot-id>",
  "auction bids <lot-id> [cursor]",
].join("\n")

async function main() {
  const [command, lotId, ...args] = process.argv.slice(2)
  const [first, second, third] = args
  const validCommand = command === "worker" ? lotId === undefined
    : command === "start" || command === "status" ? lotId && args.length === 0
    : command === "bid" ? lotId && args.length >= 2 && args.length <= 3
    : command === "close" ? lotId && args.length >= 1 && args.length <= 2
    : command === "bids" && lotId && args.length <= 1
  if (!validCommand) throw new Error(usage)

  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801"
  const cacheDirectory = resolve(process.env.AUCTION_CACHE_DIR ?? ".local/cache")
  const { controller, stop } = await openAuctionApplication(serverAddress, cacheDirectory)
  try {
    if (command === "worker") {
      const signals = new AbortController()
      try {
        const ending = Promise.race([
          once(process, "SIGINT", { signal: signals.signal }),
          once(process, "SIGTERM", { signal: signals.signal }),
        ])
        console.log(`Auction worker ready (PID ${process.pid}).`)
        await ending
      } finally {
        signals.abort()
      }
      return
    }

    if (!lotId) throw new Error(usage)
    let result: unknown
    switch (command) {
      case "start":
        result = await controller.start(lotId)
        break
      case "bid":
        result = await controller.placeBid(lotId, { bidder: first, amountUsd: Number(second) }, third)
        break
      case "close":
        result = await controller.closeAuction(lotId, first!, second)
        break
      case "status":
        result = await controller.getStatus(lotId)
        break
      case "bids":
        result = await controller.listBids(lotId, first === undefined ? undefined : Number(first))
        break
    }
    console.log(JSON.stringify(result, null, 2))
  } finally {
    await stop()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
