import { createHash } from "node:crypto";
import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import type { Context } from "@superdurable/dex";
import type { Adjustment } from "./model.js";

const minute = 60_000;
export const stageTimeoutMs = {
  approval: 241 * minute,
  open: 30_000,
  compute: 6 * minute,
  save: 30_000,
};

type Endpoint = keyof typeof stageTimeoutMs;

const paths: Record<Endpoint, string> = {
  approval: "approvals/checks",
  open: "spreadsheet/revision-drafts",
  compute: "spreadsheet/revision-drafts/compute",
  save: "spreadsheet/revision-drafts/save",
};

export class BudgetServices {
  constructor(private readonly baseUrl?: URL) {}

  async check(context: Context, adjustment: Adjustment): Promise<void> {
    const body = await this.post(context, "approval", adjustment);
    if (body.result !== "passed" || body.department !== adjustment.department) {
      throw new Error("Approval service did not confirm the adjustment");
    }
  }

  async open(context: Context, adjustment: Adjustment): Promise<void> {
    const body = await this.post(context, "open", adjustment);
    if (typeof body.draft_number !== "string" || body.department !== adjustment.department) {
      throw new Error("Spreadsheet service did not confirm an open draft");
    }
  }

  async compute(context: Context, department: string): Promise<"computed" | "obsolete"> {
    const body = await this.post(context, "compute", { department });
    if (body.outcome === "obsolete") return "obsolete";
    if (body.status !== "computed" || body.department !== department) {
      throw new Error("Spreadsheet service did not confirm computation");
    }
    return "computed";
  }

  async save(context: Context, department: string): Promise<void> {
    const body = await this.post(context, "save", { department });
    if (body.status !== "saved" || body.department !== department) {
      throw new Error("Spreadsheet service did not confirm the save");
    }
  }

  private async post(
    context: Context,
    endpoint: Endpoint,
    payload: { readonly department: string },
  ): Promise<Record<string, unknown>> {
    if (!this.baseUrl) throw new Error("DEX_TEST_SERVICES_URL is required for the worker");

    const url = new URL(paths[endpoint], this.baseUrl);
    const transport = url.protocol === "https:" ? requestHttps : requestHttp;
    const data = JSON.stringify(payload);
    const key = createHash("sha256")
      .update(JSON.stringify([context.flowId, context.runId, endpoint, payload.department]))
      .digest("hex");
    // These calls can stay silent for hours. Node's fetch has a shorter default
    // header timeout. Bound the whole request explicitly and observe Dex cancellation.
    const signal = AbortSignal.any([
      context.cancellationSignal,
      AbortSignal.timeout(stageTimeoutMs[endpoint] - 5_000),
    ]);
    const [status, raw] = await new Promise<[number, string]>((resolve, reject) => {
      const request = transport(url, {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
          "Idempotency-Key": key,
        },
      }, (response) => {
        response.setEncoding("utf8");
        let rawBody = "";
        response.on("data", (chunk: string) => { rawBody += chunk; });
        response.once("error", reject);
        response.once("end", () => resolve([response.statusCode ?? 0, rawBody]));
      });
      request.once("error", reject);
      request.end(data);
    });

    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      throw new Error(`${endpoint} returned invalid JSON (HTTP ${status})`);
    }
    if (endpoint === "compute" && status === 409 && body.outcome === "obsolete") {
      return { outcome: "obsolete" };
    }
    if (status !== 200) {
      throw new Error(`${endpoint} returned HTTP ${status}`);
    }
    // Only a 409 response with the documented outcome withdraws an adjustment.
    if (endpoint === "compute" && body.outcome === "obsolete") {
      throw new Error("Spreadsheet service returned an invalid obsolete response");
    }
    return body;
  }
}

export function configuredServices(): BudgetServices {
  const address = process.env.DEX_TEST_SERVICES_URL;
  if (!address) throw new Error("Set DEX_TEST_SERVICES_URL before starting the worker");
  const url = new URL(address.endsWith("/") ? address : `${address}/`);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
  }
  return new BudgetServices(url);
}
