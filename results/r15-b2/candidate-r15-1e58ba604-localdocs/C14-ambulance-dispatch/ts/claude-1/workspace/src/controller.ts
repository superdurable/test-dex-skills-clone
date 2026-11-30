import { createServer, type Server } from "node:http";
import { FlowAlreadyStartedError, type Client } from "@superdurable/dex";
import {
  IncidentFlow, crewAnswers, dispatch1, dispatch2, geoGivenUp, incidentAttr, location, selectedCrews, stations, status,
} from "./incident-flow.js";

/** Starts incidents and reads their state. The only user action is reporting an incident. */
export class IncidentController {
  public constructor(private readonly client: Client, private readonly flow: IncidentFlow) {}

  /** Idempotent: the same incident number never starts a second Flow. */
  public async startIncident(incidentNumber: string, address: string): Promise<void> {
    try {
      await this.client.startFlow(this.flow, incidentNumber, { incidentNumber, address }, {
        requestId: `start-${incidentNumber}`,
        ignoreAlreadyStarted: true,
      });
    } catch (e) {
      if (!(e instanceof FlowAlreadyStartedError)) throw e;
    }
  }

  /** Dispatcher view: location used, provider that found it, crews dispatched. */
  public async getIncident(incidentNumber: string) {
    let info;
    try {
      info = await this.client.describeFlow(incidentNumber);
    } catch {
      return undefined;
    }
    const [st, inc, loc, given, sts, answers, selected, d1, d2] = await this.client.getAttributes(
      incidentNumber, status, incidentAttr, location, geoGivenUp, stations, crewAnswers, selectedCrews, dispatch1, dispatch2);
    return {
      incidentNumber,
      address: inc?.address,
      flowStatus: info.status,
      status: st ?? "STARTING",
      location: loc && {
        latitude: loc.latitude, longitude: loc.longitude, formattedAddress: loc.formattedAddress, foundByProvider: loc.provider,
      },
      providersGivenUp: given ?? [],
      stationsAsked: sts ?? [],
      crewsAnswered: answers ?? [],
      crewsSelected: selected ?? [],
      dispatchedCrews: [d1, d2].filter((d) => d?.ok).map((d) => ({
        stationId: d!.crew.stationId, crewId: d!.crew.crewId, arrivalEstimateMinutes: d!.crew.arrivalEstimateMinutes,
        dispatchNumber: d!.result?.dispatchNumber,
      })),
      dispatchFailures: [d1, d2].filter((d) => d && !d.ok).map((d) => ({ crewId: d!.crew.crewId, error: d!.error })),
    };
  }

  /** Minimal JSON HTTP API: POST /incidents, GET /incidents/:number. */
  public listen(port: number): Server {
    const server = createServer(async (req, res) => {
      const send = (code: number, body: unknown) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
      try {
        const url = new URL(req.url ?? "/", "http://x");
        if (req.method === "POST" && url.pathname === "/incidents") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const b = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          if (typeof b.incidentNumber !== "string" || !b.incidentNumber || typeof b.address !== "string" || !b.address) {
            return send(400, { error: "incidentNumber and address are required strings" });
          }
          await this.startIncident(b.incidentNumber, b.address);
          return send(202, { incidentNumber: b.incidentNumber });
        }
        const m = /^\/incidents\/([^/]+)$/.exec(url.pathname);
        if (req.method === "GET" && m) {
          const r = await this.getIncident(decodeURIComponent(m[1]));
          return r ? send(200, r) : send(404, { error: "unknown incident" });
        }
        send(404, { error: "not found" });
      } catch (e) {
        send(500, { error: String(e) });
      }
    });
    server.listen(port);
    return server;
  }
}
