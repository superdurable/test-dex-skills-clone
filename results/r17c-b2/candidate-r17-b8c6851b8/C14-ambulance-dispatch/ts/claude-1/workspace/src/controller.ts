import { Client, FlowAlreadyStartedError, IdReusePolicy } from "@superdurable/dex";
import { IncidentFlow, type IncidentInput, type IncidentState } from "./incident-flow.js";

export const flowIdFor = (incidentNumber: string) => `incident-${incidentNumber}`;

/** Minimal controller: the one user action (report an incident) and the state read. */
export class IncidentController {
  constructor(private readonly client: Client, private readonly flow: IncidentFlow) {}

  /** Start dispatching for an incident. Repeating the call with the same input is safe. */
  async reportIncident(input: IncidentInput): Promise<{ flowId: string }> {
    const flowId = flowIdFor(input.incidentNumber);
    try {
      await this.client.startFlow(this.flow, flowId, input, {
        requestId: `start-${input.incidentNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
    } catch (e) {
      if (!(e instanceof FlowAlreadyStartedError)) throw e;
    }
    return { flowId };
  }

  /** Location used, the provider that found it, and the crews dispatched. */
  async getState(incidentNumber: string): Promise<IncidentState> {
    return this.client.invokeRPC(this.flow.getIncidentState, flowIdFor(incidentNumber));
  }

  async waitUntilClosed(incidentNumber: string, timeoutMs = 600_000): Promise<string> {
    return (await this.client.waitForFlow(flowIdFor(incidentNumber), timeoutMs)).status;
  }
}
