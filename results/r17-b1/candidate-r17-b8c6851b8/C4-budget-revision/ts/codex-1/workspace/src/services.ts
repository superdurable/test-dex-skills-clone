import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Adjustment } from "./flow.js";

interface ServiceBody {
  result?: string;
  status?: string;
  outcome?: string;
  error?: string;
  draft_number?: string;
  sheet_version?: number | string;
}

export class BudgetServices {
  private readonly base: URL;

  constructor(baseUrl?: string) {
    if (!baseUrl) throw new Error("Set DEX_TEST_SERVICES_URL for the worker.");
    this.base = new URL(baseUrl);
    if (!["http:", "https:"].includes(this.base.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS URL.");
    }
  }

  async approve(adjustment: Adjustment, signal: AbortSignal): Promise<void> {
    const response = await this.post("/approvals/checks", adjustment, signal);
    if (response.result !== "passed") throw new Error("Approval did not return passed.");
  }

  async openDraft(adjustment: Adjustment, signal: AbortSignal): Promise<void> {
    const response = await this.post("/spreadsheet/revision-drafts", adjustment, signal);
    if (typeof response.draft_number !== "string") throw new Error("Missing draft number.");
  }

  async compute(department: string, signal: AbortSignal): Promise<"computed" | "obsolete"> {
    const response = await this.post("/spreadsheet/revision-drafts/compute", { department }, signal);
    if (response.outcome === "obsolete") return "obsolete";
    if (response.status !== "computed") throw new Error("Spreadsheet did not return computed.");
    return "computed";
  }

  async save(department: string, signal: AbortSignal): Promise<number> {
    const response = await this.post("/spreadsheet/revision-drafts/save", { department }, signal);
    const reportedVersion = response.sheet_version;
    const version = typeof reportedVersion === "string" && /^\d+$/.test(reportedVersion)
      ? Number(reportedVersion)
      : reportedVersion;
    if (response.status !== "saved" || typeof version !== "number" || !Number.isSafeInteger(version)) {
      throw new Error("Spreadsheet did not return saved and a sheet version.");
    }
    return version;
  }

  private post(path: string, fields: object, signal: AbortSignal): Promise<ServiceBody> {
    const url = new URL(path, this.base);
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const payload = JSON.stringify(fields);

    // Native HTTP has no five-minute response-header timeout. Dex bounds the
    // attempt and supplies the abort signal, including for the four-hour check.
    return new Promise((resolve, reject) => {
      const req = request(url, {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ServiceBody;
            const status = res.statusCode ?? 0;
            if (status === 200 || (status === 409 && body.outcome === "obsolete")) {
              resolve(body);
              return;
            }
            reject(new Error(`HTTP ${status} from ${path}: ${body.error ?? "request failed"}`));
          } catch (error) {
            reject(error);
          }
        });
      });
      req.on("error", reject);
      req.end(payload);
    });
  }
}
