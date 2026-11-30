import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { GymController } from "./controller.js";
import { GymFlow } from "./gym-flow.js";

/** Starts the process (Worker + Client) and returns the controller and a stop function. */
export async function startGymApplication(serverAddress: string, blobCacheDirectory: string) {
  const gymFlow = new GymFlow();
  const registry = new Registry([gymFlow]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 1 << 30 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress });
  const controller = new GymController(client, gymFlow);
  const stop = async () => {
    await worker.close();
    await client.close();
    blobCache.close();
  };
  return { controller, stop };
}

// Demo: node dist/main.js  (needs a Dex server, e.g. `dexcli dev`; set DEX_FLOW_SERVICE_ADDRESS)
if (import.meta.url === `file://${process.argv[1]}`) {
  const address = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const app = await startGymApplication(address, await mkdtemp(join(tmpdir(), "gym-cache-")));
  const gym = `demo-${process.argv[2] ?? "1"}`;
  try {
    const c = app.controller;
    await c.joinGym(gym, "Demo Gym");
    console.log(await c.registerMember(gym, { cardNumber: " abc-12345", name: "Ada", tier: "gold", waiverSignedOn: "2026-01-02", beltCertified: false }));
    console.log(await c.updateMember(gym, "ABC-12345", { beltCertified: true }));
    console.log(await c.getMember(gym, "abc-12345 "));
    for (let i = 0; i < 230; i++) await c.recordCheckIn(gym, "abc-12345", new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString());
    await new Promise((r) => setTimeout(r, 3000));
    const p1 = await c.getCheckInPage(gym);
    console.log(p1.entries.length, p1.nextPageToken, (await c.getCheckInPage(gym, p1.nextPageToken)).entries.length);
    await c.leaveGym(gym);
  } finally {
    await app.stop();
  }
}
