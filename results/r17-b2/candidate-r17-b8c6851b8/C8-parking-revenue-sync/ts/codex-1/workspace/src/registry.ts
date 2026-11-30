import { Registry } from "@superdurable/dex";
import { ParkingTreasuryAgreement } from "./agreement.js";
import { ParkingServices } from "./services.js";

export function createRegistry(servicesUrl?: string) {
  const agreement = new ParkingTreasuryAgreement(new ParkingServices(servicesUrl));
  return { agreement, registry: new Registry([agreement]) };
}

export function dexAddress(): string {
  return process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
}
