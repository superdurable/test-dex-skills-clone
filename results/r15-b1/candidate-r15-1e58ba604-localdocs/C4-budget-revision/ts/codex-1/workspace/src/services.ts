import { createHash } from "node:crypto";
import type { AsyncContext } from "@superdurable/dex";

export interface Adjustment {
  department: string;
  amount_usd: number;
}

export const stageTimeoutMs = {
  approval: 4 * 60 * 60_000,
  open: 15_000,
  compute: 5 * 60_000,
  save: 15_000,
};

export type Stage = keyof typeof stageTimeoutMs;

interface ProviderResult<T> {
  value: T;
  answeredAt: string;
}

export class BudgetServices {
  constructor(private readonly baseUrl?: URL) {}

  async approve(context: AsyncContext, adjustment: Adjustment): Promise<boolean> {
    const body = await this.call(context, "approval", "/approvals/checks", adjustment);
    if (typeof body.result !== "string") throw new Error("Invalid approval response");
    return body.result === "passed";
  }

  async open(context: AsyncContext, adjustment: Adjustment): Promise<void> {
    await this.checkpoint(context, async () => {
      const body = await this.call(context, "open", "/spreadsheet/revision-drafts", adjustment);
      if (typeof body.draft_number !== "string") throw new Error("Invalid draft response");
      return body.draft_number;
    });
  }

  async compute(context: AsyncContext, department: string): Promise<ProviderResult<"computed" | "obsolete">> {
    return this.checkpoint(context, async () => {
      const body = await this.call(context, "compute", "/spreadsheet/revision-drafts/compute", { department });
      if (body.outcome === "obsolete") return "obsolete";
      if (body.status !== "computed") throw new Error("Invalid compute response");
      return "computed";
    });
  }

  async save(context: AsyncContext, department: string): Promise<ProviderResult<{ sheetVersion?: number }>> {
    return this.checkpoint(context, async () => {
      const body = await this.call(context, "save", "/spreadsheet/revision-drafts/save", { department });
      if (body.status !== "saved") throw new Error("Invalid save response");
      const version = body.sheet_version;
      // The live service can encode this documented numeric field as a string.
      const sheetVersion = typeof version === "string" && /^\d+$/.test(version) ? Number(version) : version;
      return typeof sheetVersion === "number" && Number.isSafeInteger(sheetVersion)
        ? { sheetVersion }
        : {};
    });
  }

  // A retry can reuse a response already checkpointed by this Step execution.
  private async checkpoint<T>(context: AsyncContext, call: () => Promise<T>): Promise<ProviderResult<T>> {
    const previous = context.getLastHeartbeatValue<ProviderResult<T>>();
    if (previous) return previous;
    const result = { value: await call(), answeredAt: new Date().toISOString() };
    await context.recordHeartbeat(result);
    return result;
  }

  private async call(
    context: AsyncContext,
    stage: Stage,
    route: string,
    request: { department: string; amount_usd?: number },
  ): Promise<Record<string, unknown>> {
    if (!this.baseUrl) throw new Error("DEX_TEST_SERVICES_URL is required by the Worker");
    const idempotencyKey = createHash("sha256")
      .update(JSON.stringify([context.flowId, context.runId, request.department, stage]))
      .digest("hex");
    const response = await fetch(new URL(route, this.baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
      body: JSON.stringify(request),
      signal: AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(stageTimeoutMs[stage] + 5_000)]),
    });
    if (!response.ok && !(stage === "compute" && response.status === 409)) {
      await response.body?.cancel();
      throw new Error(`${stage} service returned HTTP ${response.status}`);
    }
    const body: unknown = await response.json();
    if (!body || typeof body !== "object") throw new Error(`Invalid ${stage} response`);
    if (!response.ok && !("outcome" in body && body.outcome === "obsolete")) {
      throw new Error(`${stage} service returned HTTP ${response.status}`);
    }
    return body as Record<string, unknown>;
  }
}
