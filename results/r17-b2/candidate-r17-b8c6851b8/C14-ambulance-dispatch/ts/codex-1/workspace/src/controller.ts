import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  DexServiceError, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, InitialAttribute, type Client,
} from "@superdurable/dex";
import {
  dispatchOutcomes, failure, incidentInput, locationUsed, parseIncident, phase, selectedCrews,
  type AmbulanceDispatch, type Incident,
} from "./incident.js";

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function flowId(incidentNumber: string): string {
  return `ambulance-incident-${digest(incidentNumber)}`;
}

function respond(response: ServerResponse, status: number, data: object): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(data));
}

class BadRequest extends Error {}

async function readIncident(request: IncomingMessage): Promise<Incident> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) {
      request.resume();
      throw new BadRequest("Incident body is too large");
    }
    chunks.push(chunk);
  }
  try {
    return parseIncident(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch (error) {
    throw new BadRequest(error instanceof SyntaxError ? "Expected a JSON incident body" : (error as Error).message);
  }
}

export function createController(client: Client, flow: AmbulanceDispatch) {
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "POST" && pathname === "/incidents") {
      const incident = await readIncident(request);
      const id = flowId(incident.incident_number);
      const runId = await client.startFlow(flow, id, incident, {
        requestId: digest(JSON.stringify(incident)),
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(incidentInput, incident), InitialAttribute.of(phase, "locating")],
      });
      const path = `/incidents/${encodeURIComponent(incident.incident_number)}`;
      response.setHeader("Location", path);
      respond(response, 202, { incident_number: incident.incident_number, flow_id: id, run_id: runId });
      return;
    }

    const incidentPath = /^\/incidents\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && incidentPath) {
      let incidentNumber: string;
      try {
        incidentNumber = decodeURIComponent(incidentPath[1]);
      } catch {
        throw new BadRequest("Invalid incident number encoding");
      }
      const id = flowId(incidentNumber.trim());
      const info = await client.describeFlow(id);
      const [incident, currentPhase, location, assignments, reason, first, second] =
        await client.getFlowRunAttributes(
          id, info.runId, incidentInput, phase, locationUsed, selectedCrews, failure,
          dispatchOutcomes.instance("first"), dispatchOutcomes.instance("second"),
        );

      const outcomes = { first, second };
      const crews = (assignments ?? []).map(({ slot, crew, reference }) => ({
        ...crew,
        reference,
        dispatch_status: outcomes[slot]?.status ?? "pending",
        dispatch_number: outcomes[slot]?.status === "confirmed" ? outcomes[slot].receipt.dispatch_number : null,
      }));
      const engineFailed = ["failed", "canceled", "terminated"].includes(info.status);
      respond(response, 200, {
        incident_number: incident?.incident_number ?? incidentNumber,
        address: incident?.address,
        status: engineFailed ? "failed" : currentPhase,
        location: location ?? null,
        selected_crews: crews,
        dispatched_crews: crews.filter(crew => crew.dispatch_status === "confirmed"),
        failure: reason ?? (engineFailed ? `Dex run ended with status ${info.status}` : null),
      });
      return;
    }

    respond(response, 404, { error: "Route not found" });
  }

  return createServer((request, response) => {
    handle(request, response).catch(error => {
      if (error instanceof BadRequest) {
        respond(response, 400, { error: error.message });
      } else if (error instanceof FlowAlreadyStartedError) {
        respond(response, 409, { error: "This incident number is already registered with a different address" });
      } else if (error instanceof FlowNotFoundError) {
        respond(response, 404, { error: "Incident not found" });
      } else {
        console.error(error);
        if (error instanceof DexServiceError) {
          respond(response, 503, { error: "Dex request could not be confirmed" });
        } else {
          respond(response, 500, { error: "Internal server error" });
        }
      }
    });
  });
}
