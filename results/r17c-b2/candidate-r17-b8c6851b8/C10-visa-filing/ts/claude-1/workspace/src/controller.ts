import {
  AttributeMatch, Client, FlowTimeoutPolicy, InitialAttribute,
  type Registry,
} from "@superdurable/dex";
import type { ApplicationInput } from "./services.js";
import {
  FLOW_DEADLINE_MS, Phase, VisaApplicationFlow, applicationNumber, caseNumber, checkStatus, flowIdFor, phase, pickupSlot, traveler,
} from "./visa-application-flow.js";

export interface ApplicationState {
  readonly applicationNumber: string;
  readonly phase: string;
  readonly checkStatus: string;
  readonly caseNumber?: string;
  readonly pickupSlot?: string;
  readonly closed: boolean;
}

/** Minimal controller: starts the process, triggers user actions, reads state. */
export class VisaController {
  public constructor(private readonly client: Client, private readonly flow: VisaApplicationFlow) {}

  /** Idempotent per application number: repeating a start attaches to the same run. */
  public async startApplication(input: ApplicationInput): Promise<string> {
    return this.client.startFlow(this.flow, flowIdFor(input.applicationNumber), input, {
      requestId: `start-${input.applicationNumber}`,
      ignoreAlreadyStarted: true,
      timeoutMs: FLOW_DEADLINE_MS,
      timeoutPolicy: FlowTimeoutPolicy.HANDLER,
      attributes: [
        InitialAttribute.of(phase, Phase.SUBMITTING),
        InitialAttribute.of(checkStatus, ""),
        InitialAttribute.of(traveler, input.traveler),
        InitialAttribute.of(applicationNumber, input.applicationNumber),
      ],
    });
  }

  /** User action: the traveler picks a passport pickup slot (after approval). */
  public async choosePickupSlot(appNo: string, slot: string): Promise<{ accepted: boolean; reason?: string }> {
    return this.client.invokeRPC(this.flow.choosePickupSlot, flowIdFor(appNo), slot);
  }

  /** Current state; works for running and retained closed applications. */
  public async getState(appNo: string): Promise<ApplicationState> {
    const id = flowIdFor(appNo);
    const [p, c, n, s] = await this.client.getAttributes(id, phase, checkStatus, caseNumber, pickupSlot);
    const info = await this.client.describeFlow(id);
    return {
      applicationNumber: appNo, phase: p ?? "unknown", checkStatus: c ?? "",
      caseNumber: n || undefined, pickupSlot: s || undefined,
      closed: String(info.status).toLowerCase() !== "running",
    };
  }

  /**
   * Live updates: resolves with the new state once the check status or phase differs from what the
   * viewer already has, or with the current state after timeoutMs. Viewers loop on this call.
   */
  public async waitForChange(appNo: string, known: { phase: string; checkStatus: string }, timeoutMs = 25_000): Promise<ApplicationState> {
    const id = flowIdFor(appNo);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const current = await this.getState(appNo);
      if (current.phase !== known.phase || current.checkStatus !== known.checkStatus || current.closed) return current;
      const left = deadline - Date.now();
      if (left <= 0) return current;
      try {
        // Either attribute changing wakes us; check-status changes on every observed transition.
        await Promise.race([
          this.client.waitForAttributeMatch(id, checkStatus, AttributeMatch.notEqualTo(known.checkStatus), { requestTimeoutMs: left }),
          this.client.waitForAttributeMatch(id, phase, AttributeMatch.notEqualTo(known.phase), { requestTimeoutMs: left }),
        ]);
      } catch {
        // timeout, or the Flow closed meanwhile: re-read the committed state.
        if (Date.now() >= deadline) return this.getState(appNo);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
}
