import { createHash } from "node:crypto";
import { Client, FlowAlreadyStartedError, IdReusePolicy, InitialAttribute } from "@superdurable/dex";
import { dispatchOutcomes, incidentState } from "./ambulance-dispatch.js";
import { openDispatchCache, registerDispatch, serverAddress } from "./dex.js";
import type { Incident } from "./ambulance-dispatch.js";

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function main() {
  const [command, incidentNumber, address, ...extra] = process.argv.slice(2);
  const starts = command === "start" && address !== undefined && address.trim().length > 0;
  const reads = command === "status" && address === undefined;
  if (!incidentNumber?.trim() || extra.length || (!starts && !reads)) {
    throw new Error('Usage: dispatch start <incident-number> "<caller address>" | dispatch status <incident-number>');
  }

  const flowId = `ambulance-incident-${digest(incidentNumber)}`;
  const { flow, registry } = registerDispatch();
  const cache = openDispatchCache();
  const client = new Client(registry, cache, { serverAddress });
  try {
    if (starts) {
      const incident: Incident = { incident_number: incidentNumber, address };
      try {
        const runId = await client.startFlow(flow, flowId, incident, {
          attributes: [InitialAttribute.of(incidentState, { incident, stage: "locating" })],
          idReusePolicy: IdReusePolicy.DISALLOW,
          requestId: `start-${digest(JSON.stringify(incident))}`,
          ignoreAlreadyStarted: true,
        });
        console.log(JSON.stringify({ flow_id: flowId, run_id: runId }));
      } catch (error) {
        if (error instanceof FlowAlreadyStartedError) {
          throw new Error("This incident number already has a run with different start details", { cause: error });
        }
        throw error;
      }
    } else {
      const info = await client.describeFlow(flowId);
      const [state, first, second] = await client.getAttributes(
        flowId, incidentState, dispatchOutcomes.instance("first"), dispatchOutcomes.instance("second"),
      );
      console.log(JSON.stringify({
        flow_id: flowId,
        run_id: info.runId,
        dex_status: info.status,
        ...state,
        dispatch_outcomes: [first, second].filter((outcome) => outcome !== undefined),
      }, null, 2));
    }
  } finally {
    try {
      await client.close();
    } finally {
      cache.close();
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
