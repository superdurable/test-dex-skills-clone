import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { SCORING_TIMEOUT_MS, type Grade, type GradingJob } from "./model.js";

export class ScoringService {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    const base = new URL(baseUrl);
    if (base.protocol !== "http:" && base.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
    }
    this.endpoint = new URL("scoring/scores", baseUrl.replace(/\/?$/, "/"));
  }

  async score(job: GradingJob, cancellation: AbortSignal): Promise<Grade> {
    const { grading_number, sheet_id, candidate_number } = job;
    const body = JSON.stringify({ grading_number, sheet_id, candidate_number });
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(SCORING_TIMEOUT_MS)]);
    const request = this.endpoint.protocol === "https:" ? httpsRequest : httpRequest;

    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = request(this.endpoint, {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      }, resolve);
      outgoing.once("error", reject);
      outgoing.end(body);
    });

    const chunks: Buffer[] = [];
    for await (const chunk of response) {
      chunks.push(chunk);
    }

    if (response.statusCode !== 200) {
      return { status: "failed", error: `Scoring service returned HTTP ${response.statusCode}` };
    }

    let result: { sheet_id?: unknown; score?: unknown } | null;
    try {
      result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return { status: "failed", error: "Scoring service returned invalid JSON" };
    }
    if (result?.sheet_id !== sheet_id || typeof result.score !== "number" ||
        !Number.isFinite(result.score)) {
      return { status: "failed", error: "Scoring service returned an invalid score" };
    }
    return { status: "graded", sheet_id, score: result.score };
  }
}
