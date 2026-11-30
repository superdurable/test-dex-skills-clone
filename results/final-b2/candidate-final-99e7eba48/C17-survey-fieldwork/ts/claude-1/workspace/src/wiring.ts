import type { Client } from "@superdurable/dex";
import type { StudyFlow } from "./study-flow.js";

/** Filled after bootstrap, so Flows never import the Client or each other circularly. */
export interface Wiring {
  client?: Client;
  studyFlow?: StudyFlow;
}

export function requireClient(wiring: Wiring): Client {
  if (!wiring.client) throw new Error("Client is not wired yet");
  return wiring.client;
}
