import type { Client } from "@superdurable/dex";
import type { AdoptionApplicationFlow } from "./adoption-application-flow.js";
import type { HomeVisitFlow } from "./home-visit-flow.js";

/**
 * Holder for objects that Steps need but that exist only after bootstrap
 * (the Client and the registered Flow instances). Set once by bootstrap.
 */
export class DexRuntime {
  private clientValue?: Client;
  private applicationFlowValue?: AdoptionApplicationFlow;
  private homeVisitFlowValue?: HomeVisitFlow;

  public set(client: Client, applicationFlow: AdoptionApplicationFlow, homeVisitFlow: HomeVisitFlow): void {
    this.clientValue = client;
    this.applicationFlowValue = applicationFlow;
    this.homeVisitFlowValue = homeVisitFlow;
  }

  public get client(): Client {
    if (!this.clientValue) throw new Error("DexRuntime is not initialized");
    return this.clientValue;
  }

  public get applicationFlow(): AdoptionApplicationFlow {
    if (!this.applicationFlowValue) throw new Error("DexRuntime is not initialized");
    return this.applicationFlowValue;
  }

  public get homeVisitFlow(): HomeVisitFlow {
    if (!this.homeVisitFlowValue) throw new Error("DexRuntime is not initialized");
    return this.homeVisitFlowValue;
  }
}
