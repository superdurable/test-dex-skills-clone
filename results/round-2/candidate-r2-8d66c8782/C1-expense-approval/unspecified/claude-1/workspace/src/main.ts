// Demo: DEX_SERVER_ADDRESS=<address printed by `dexcli dev`> npm start
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApplication } from "./app.js";

const address = process.env.DEX_SERVER_ADDRESS;
if (!address) throw new Error("set DEX_SERVER_ADDRESS to the Server address printed by dexcli dev");
const app = await startApplication(address, mkdtempSync(join(tmpdir(), "claims-cache-")));
const c = app.controller;
const run = `${Date.now() % 1_000_000}`; // demo-only uniqueness for repeated runs
try {
  const small = `S${run}`;
  await c.submitClaim({ claimNumber: small, employee: "alice", manager: "bob", amountCents: 12_000, description: "Taxi" });
  const large = `L${run}`;
  await c.submitClaim({ claimNumber: large, employee: "alice", manager: "bob", amountCents: 250_000, description: "Conference" });
  console.log("large, pending:", await c.getClaim(large));
  const [a, b] = await Promise.all([c.decideAsManager(large, "bob", true, "ok"), c.decideAsManager(large, "bob", false, "no")]);
  console.log("concurrent decisions:", a, b);
  for (let i = 0; i < 20; i++) {
    const v = await c.getClaim(small);
    if (v.status === "paid") break;
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log("small:", await c.getClaim(small));
  await new Promise((r) => setTimeout(r, 2000));
  console.log("large:", await c.getClaim(large));
} finally {
  await app.stop();
}
