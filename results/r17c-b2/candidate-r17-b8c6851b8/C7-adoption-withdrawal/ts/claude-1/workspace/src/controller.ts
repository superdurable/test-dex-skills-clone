import http from "node:http";
import {
  FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError, IdReusePolicy,
  InitialAttribute, type Client,
} from "@superdurable/dex";
import {
  applicationAttr, applicationFlowId, reasonAttr, stageAttr, stoppedVisitAttr, visitNumberAttr, visitNumberOf,
  visitOutcomeSeenAttr, type AdoptionApplicationFlow, type ApplicationInput, type ApplicationState,
} from "./application-flow.js";
import { visitOutcomeAttr, visitRequestAttr, visitStartOptions, type HomeVisitFlow, type VisitRequest } from "./visit-flow.js";

interface Deps { client: Client; application: AdoptionApplicationFlow; visits: HomeVisitFlow }

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }
const gone = (e: unknown) =>
  e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowNotFoundError || e instanceof FlowClosingError;

/** Minimal controller. Routes:
 *  POST /applications                      {applicationNumber, applicant, animal, visitNumber?}  start
 *  GET  /applications/:n                   state
 *  POST /applications/:n/decision          {approve: boolean}   counselor
 *  POST /applications/:n/withdrawal        applicant withdraws
 *  POST /visits                            {visitNumber, applicationNumber?, applicant?, animal?}  start a visit directly
 *  GET  /visits/:visitNumber               visit state
 *  POST /visits/:visitNumber/stop          stop a visit by its number
 */
export function createController({ client, application, visits }: Deps): http.Server {
  async function applicationState(n: string): Promise<ApplicationState & { found: boolean }> {
    const id = applicationFlowId(n);
    // Attribute reads need no Worker and also work after the run has closed.
    const [stage, app, visitNumber, visitOutcome, stopped, reason] = await client.getAttributes(
      id, stageAttr, applicationAttr, visitNumberAttr, visitOutcomeSeenAttr, stoppedVisitAttr, reasonAttr);
    return {
      found: stage !== undefined, applicationNumber: app?.applicationNumber ?? n, applicant: app?.applicant, animal: app?.animal,
      stage, visitNumber, visitOutcome, stoppedVisitNumber: stopped, reason,
    };
  }

  async function route(method: string, path: string, body: any): Promise<[number, unknown]> {
    const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
    if (method === "POST" && path === "/applications") {
      const input = body as ApplicationInput;
      if (!input?.applicationNumber || !input.applicant || !input.animal) throw new HttpError(400, "applicationNumber, applicant, animal required");
      try {
        await client.startFlow(application, applicationFlowId(input.applicationNumber), input, {
          requestId: `start:${input.applicationNumber}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW,
          attributes: [
            InitialAttribute.of(stageAttr, "visit_pending"), InitialAttribute.of(applicationAttr, input),
            InitialAttribute.of(visitNumberAttr, visitNumberOf(input)),
          ],
        });
      } catch (e) {
        if (e instanceof FlowAlreadyStartedError) throw new HttpError(409, "application number already used");
        throw e;
      }
      return [201, await applicationState(input.applicationNumber)];
    }
    if (parts[0] === "applications" && parts[1]) {
      const n = parts[1];
      const id = applicationFlowId(n);
      if (method === "GET" && parts.length === 2) {
        const s = await applicationState(n);
        if (!s.found) throw new HttpError(404, "no such application");
        return [200, s];
      }
      if (method === "POST" && parts[2] === "decision") {
        const result = await invokeOrState(() => client.invokeRPC(application.decide, id, { approve: body?.approve === true }), n);
        return [200, result];
      }
      if (method === "POST" && parts[2] === "withdrawal") {
        const result = await invokeOrState(() => client.invokeRPC(application.withdraw, id, body?.note ?? ""), n);
        return [200, result];
      }
    }
    if (method === "POST" && path === "/visits") {
      const request = body as VisitRequest;
      if (!request?.visitNumber) throw new HttpError(400, "visitNumber required");
      try {
        await client.startFlow(visits, request.visitNumber, request, visitStartOptions(request, `start-visit:${request.visitNumber}`));
      } catch (e) {
        if (e instanceof FlowAlreadyStartedError) throw new HttpError(409, "visit number already used");
        throw e;
      }
      return [201, await visitState(request.visitNumber)];
    }
    if (parts[0] === "visits" && parts[1]) {
      if (method === "GET" && parts.length === 2) return [200, await visitState(parts[1])];
      if (method === "POST" && parts[2] === "stop") {
        try {
          const result = await client.invokeRPC(visits.stopVisit, parts[1], body?.reason ?? "stopped");
          return [200, result];
        } catch (e) {
          if (gone(e)) return [200, { stopped: false, ...(await visitState(parts[1])) }];
          throw e;
        }
      }
    }
    throw new HttpError(404, "not found");
  }

  async function visitState(visitNumber: string) {
    const [request, outcome] = await client.getAttributes(visitNumber, visitRequestAttr, visitOutcomeAttr);
    if (!request) throw new HttpError(404, "no such visit");
    const info = await client.describeFlow(visitNumber);
    return { visitNumber, status: info.status, outcome: outcome ?? "scheduled", request };
  }

  // After the application Flow has closed, RPCs fail: the retained state says what happened.
  async function invokeOrState(call: () => Promise<unknown>, n: string): Promise<unknown> {
    try { return await call(); } catch (e) {
      if (e instanceof FlowNotFoundError && !(await applicationState(n)).found) throw new HttpError(404, "no such application");
      if (gone(e)) return { changed: false, stage: (await applicationState(n)).stage };
      throw e;
    }
  }

  return http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        try {
          const raw = Buffer.concat(chunks).toString();
          const body = raw ? JSON.parse(raw) : {};
          const [status, payload] = await route(req.method ?? "GET", new URL(req.url ?? "/", "http://x").pathname, body);
          res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
        } catch (e) {
          const status = e instanceof HttpError ? e.status : e instanceof SyntaxError ? 400 : 500;
          res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: (e as Error).message }));
        }
      })();
    });
  });
}
