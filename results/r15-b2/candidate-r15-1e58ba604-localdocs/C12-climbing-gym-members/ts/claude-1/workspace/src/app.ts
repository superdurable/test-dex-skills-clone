import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckInLogFlow } from "./check-in-log-flow.js";
import { GymFlow } from "./gym-flow.js";
import { MemberShardFlow } from "./member-shard-flow.js";

export interface GymApplication {
  readonly client: Client;
  readonly gymFlow: GymFlow;
  readonly shardFlow: MemberShardFlow;
  readonly logFlow: CheckInLogFlow;
  stop(): Promise<void>;
}

/** Registers the Flows, starts the Worker, and creates the Client. */
export async function startGymApplication(serverAddress: string): Promise<GymApplication> {
  let client: Client | undefined;
  let gymFlow!: GymFlow;
  let logFlow!: CheckInLogFlow;
  const shardFlow = new MemberShardFlow();
  const deps = {
    client: () => client!,
    shardFlow: () => shardFlow,
    logFlow: () => logFlow,
    gym: () => gymFlow,
  };
  logFlow = new CheckInLogFlow(deps);
  gymFlow = new GymFlow(deps);
  const registry = new Registry([gymFlow, shardFlow, logFlow]);
  const cacheDirectory = await mkdtemp(join(tmpdir(), "gym-cache-"));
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
  client = new Client(registry, blobCache, { serverAddress });
  const started = client;
  return {
    client: started, gymFlow, shardFlow, logFlow,
    async stop() {
      await worker.close();
      await started.close();
      blobCache.close();
      await rm(cacheDirectory, { recursive: true, force: true });
    },
  };
}
