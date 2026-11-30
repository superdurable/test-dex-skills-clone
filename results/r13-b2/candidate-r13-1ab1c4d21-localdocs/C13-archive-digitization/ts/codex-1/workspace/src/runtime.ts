import { resolve } from "node:path";
import { Registry, openBlobCache } from "@superdurable/dex";
import { DigitizationFlow } from "./digitization.js";
import { HttpBoxServices } from "./services.js";

export function dexRuntime(role: "worker" | "controller") {
  const baseUrl = process.env.DEX_TEST_SERVICES_URL;
  if (role === "worker" && !baseUrl) throw new Error("Set DEX_TEST_SERVICES_URL before starting the worker");

  const flow = new DigitizationFlow(new HttpBoxServices(role === "worker" ? baseUrl : undefined));
  const registry = new Registry([flow]);
  const cache = openBlobCache({
    directory: resolve(process.env.DEX_CACHE_DIR ?? ".dex/cache", role),
    maxBytes: 64 * 1024 * 1024,
  });
  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  return { flow, registry, cache, serverAddress };
}
