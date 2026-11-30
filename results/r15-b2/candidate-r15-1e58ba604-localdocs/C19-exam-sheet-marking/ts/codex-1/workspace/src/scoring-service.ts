import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { ONE_HOUR_MS, type GradingRequest } from "./model.js";

export type ScoringResult =
  | { status: "graded"; score: number }
  | { status: "failed"; error: string };

export class ScoringService {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL("/scoring/scores", baseUrl);
    if (this.endpoint.protocol !== "http:" && this.endpoint.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS URL");
    }
  }

  async score(job: GradingRequest, cancellationSignal: AbortSignal): Promise<ScoringResult> {
    const signal = AbortSignal.any([cancellationSignal, AbortSignal.timeout(ONE_HOUR_MS + 60_000)]);
    const body = JSON.stringify({
      grading_number: job.gradingNumber,
      sheet_id: job.sheetId,
      candidate_number: job.candidateNumber,
    });
    const sendRequest = this.endpoint.protocol === "https:" ? httpsRequest : httpRequest;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = sendRequest(this.endpoint, {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      }, resolve);
      request.on("error", reject);
      request.end(body);
    });

    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk);
    const status = response.statusCode;
    if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
      return { status: "failed", error: `Scoring service rejected the sheet (HTTP ${status})` };
    }
    if (status !== 200) throw new Error(`Unconfirmed score (HTTP ${status})`);

    const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (result?.sheet_id !== job.sheetId || typeof result.score !== "number" || !Number.isFinite(result.score)) {
      throw new Error("Scoring service returned an invalid score");
    }
    return { status: "graded", score: result.score };
  }
}
