import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openBlobCache, Registry } from "@superdurable/dex";
import { AmbulanceDispatchFlow } from "./dispatch-flow.js";
import { DispatchServices } from "./services.js";

export function createRuntime(runWorker = false) {
  const services = new DispatchServices(process.env.DEX_TEST_SERVICES_URL);
  if (runWorker) services.checkConfiguration();

  const flow = new AmbulanceDispatchFlow(services);
  const registry = new Registry([flow]);
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  mkdirSync(".local", { recursive: true });
  const directory = mkdtempSync(join(".local", "blob-cache-"));
  const blobCache = openBlobCache({ directory, maxBytes: 64 * 1024 ** 2 });

  function closeCache(): void {
    blobCache.close();
    rmSync(directory, { recursive: true, force: true });
  }

  return { flow, registry, serverAddress, blobCache, closeCache };
}
