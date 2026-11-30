import { openBlobCache, Registry } from "@superdurable/dex";
import { AmbulanceDispatch } from "./ambulance-dispatch.js";
import type { DispatchServices } from "./services.js";

export function registerDispatch(services?: DispatchServices) {
  const flow = new AmbulanceDispatch(() => {
    if (!services) throw new Error("Dispatch services are only configured in the Worker");
    return services;
  });
  return { flow, registry: new Registry([flow]) };
}

export function openDispatchCache() {
  return openBlobCache({
    directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache",
    maxBytes: 64 * 1024 * 1024,
  });
}

export const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
