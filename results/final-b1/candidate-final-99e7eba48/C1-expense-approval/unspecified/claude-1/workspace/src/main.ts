import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startExpenseClaimApplication } from "./application.js";

// Demo: runs one small and one large claim against a Dex Server (default 127.0.0.1:8801).
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const directory = await mkdtemp(join(tmpdir(), "expense-claims-"));
const app = await startExpenseClaimApplication({ serverAddress, blobCacheDirectory: directory });
try {
  const suffix = `${process.pid}`;
  const small = `S-${suffix}`;
  const large = `L-${suffix}`;
  const { controller } = app;

  await controller.submitClaim({ claimNumber: small, employee: "ann", manager: "bob", amountCents: 45_00, description: "Taxi" });
  await controller.submitClaim({ claimNumber: large, employee: "ann", manager: "bob", amountCents: 1200_00, description: "Conference" });
  console.log("large, just submitted:", await controller.getClaimState(large));
  console.log("manager decision:", await controller.decideAsManager(large, "bob", "approve", "ok"));
  console.log("second decision:", await controller.decideAsFinanceDirector(large, "dora", "reject"));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  console.log("large:", await controller.getClaimState(large));
  console.log("small:", await controller.getClaimState(small));
} finally {
  await app.stop();
  await rm(directory, { recursive: true, force: true });
}
