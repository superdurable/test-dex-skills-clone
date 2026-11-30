import { Client, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, InitialAttribute } from "@superdurable/dex";
import { dispatchOutcomes, failure, incident, locationUsed, parseIncident, phase, selectedCrews } from "./dispatch-flow.js";
import { stableId } from "./identity.js";
import { createRuntime } from "./runtime.js";
import { nonemptyString } from "./services.js";

async function main(args: string[]): Promise<void> {
  const [command, rawNumber, address] = args;
  if (!(command === "start" && args.length === 3) && !(command === "state" && args.length === 2)) {
    throw new TypeError('Usage: incident start INCIDENT_NUMBER "ADDRESS" | incident state INCIDENT_NUMBER');
  }
  const incidentNumber = nonemptyString(rawNumber, "incidentNumber").trim();
  const flowId = stableId("incident", incidentNumber);
  const runtime = createRuntime();
  const client = new Client(runtime.registry, runtime.blobCache, { serverAddress: runtime.serverAddress });

  try {
    if (command === "start") {
      const input = parseIncident({ incidentNumber, address });
      const runId = await client.startFlow(runtime.flow, flowId, input, {
        idReusePolicy: IdReusePolicy.DISALLOW,
        requestId: stableId("start-incident", incidentNumber, input.address),
        ignoreAlreadyStarted: true,
        attributes: [InitialAttribute.of(incident, input), InitialAttribute.of(phase, "locating")],
      });
      print({ incidentNumber, flowId, runId });
      return;
    }

    const info = await client.describeFlow(flowId);
    const [details, currentPhase, location, crews, reason, first, second] = await client.getAttributes(
      flowId, incident, phase, locationUsed, selectedCrews, failure,
      dispatchOutcomes.instance("first"), dispatchOutcomes.instance("second"),
    );
    const dispatches = (crews ?? []).map((crew, index) => ({
      ...crew,
      outcome: (index === 0 ? first : second) ?? { status: "pending" },
    }));
    print({
      incident: details,
      flowId,
      runId: info.runId,
      flowStatus: info.status,
      phase: currentPhase,
      location: location ?? null,
      dispatches,
      failure: reason ?? null,
    });
  } catch (error) {
    if (error instanceof FlowAlreadyStartedError) {
      throw new Error(`Incident ${incidentNumber} already exists with a different start request`, { cause: error });
    }
    if (error instanceof FlowNotFoundError) {
      throw new Error(`Incident ${incidentNumber} was not found`, { cause: error });
    }
    throw error;
  } finally {
    try {
      await client.close();
    } finally {
      runtime.closeCache();
    }
  }
}

function print(value: object): void {
  console.log(JSON.stringify(value, null, 2));
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
