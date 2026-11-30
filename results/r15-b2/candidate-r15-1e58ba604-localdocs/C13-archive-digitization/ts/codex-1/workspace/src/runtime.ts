import { join } from "node:path";
import { Client, Registry, openBlobCache } from "@superdurable/dex";
import { ArchiveDigitization } from "./digitization.js";
import type { BoxServices } from "./services.js";

export function openRuntime(services?: BoxServices) {
  const serverAddress = process.env.DEX_SERVER_ADDRESS;
  if (!serverAddress) throw new Error("Set DEX_SERVER_ADDRESS to the Dex gRPC host:port");
  const flow = new ArchiveDigitization(services);
  const registry = new Registry([flow]);
  const cache = openBlobCache({
    directory: join(process.env.DEX_CACHE_DIR ?? ".dex/cache", services ? "worker" : "controller"),
    maxBytes: 64 * 1024 * 1024,
  });
  const client = new Client(registry, cache, { serverAddress });
  return { flow, registry, cache, client, serverAddress };
}
