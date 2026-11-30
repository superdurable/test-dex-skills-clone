import { mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

mkdirSync(".dex-local/definitions", { recursive: true });
const output = ".dex-local/definitions/PurchaseOrderFlow";
const result = spawnSync("dexcli", ["visualize", "src/purchase-order.ts", "--json", "--out", output], {
  stdio: "inherit",
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
const graph = JSON.parse(readFileSync(`${output}.json`, "utf8"));
if (graph.valid !== true) throw new Error("Purchase order Flow graph is invalid");
