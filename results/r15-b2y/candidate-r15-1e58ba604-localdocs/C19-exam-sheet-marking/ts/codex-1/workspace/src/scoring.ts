import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { HOUR_MS, type Outcome, type Work } from "./model.js";

export class ScoringService {
  private readonly url: URL;

  constructor(baseUrl: string) {
    this.url = new URL(`${baseUrl.replace(/\/+$/, "")}/scoring/scores`);
    if (this.url.protocol !== "http:" && this.url.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
    }
  }

  async score(work: Work, signal: AbortSignal): Promise<Outcome> {
    const body = JSON.stringify({
      grading_number: work.gradingNumber,
      sheet_id: work.sheetId,
      candidate_number: work.candidateNumber,
    });
    const request = this.url.protocol === "https:" ? httpsRequest : httpRequest;
    // Explicitly allow the service's full response window, including time before headers.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = request(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
        signal: AbortSignal.any([signal, AbortSignal.timeout(HOUR_MS + 10_000)]),
      }, resolve);
      outgoing.once("error", reject);
      outgoing.end(body);
    });

    if (response.statusCode !== 200) {
      response.destroy();
      return { status: "failed", error: `Scoring service returned HTTP ${response.statusCode}` };
    }

    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 16_384) {
        return { status: "failed", error: "Scoring service response is too large" };
      }
      chunks.push(chunk);
    }

    let result: unknown;
    try {
      result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return { status: "failed", error: "Scoring service returned invalid JSON" };
    }
    if (
      typeof result !== "object" || result === null ||
      !("sheet_id" in result) || result.sheet_id !== work.sheetId ||
      !("score" in result) || typeof result.score !== "number" || !Number.isFinite(result.score)
    ) {
      return { status: "failed", error: "Scoring service returned an invalid score" };
    }
    return { status: "graded", score: result.score };
  }
}
