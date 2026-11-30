import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";

mkdirSync("dist/graphs", { recursive: true });
const output = "dist/graphs/travel-conversation";
const result = spawnSync("dexcli", [
  "visualize", "src/travel-flow.ts", "--language", "typescript", "--json", "--out", output,
], { stdio: "inherit" });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const graph = JSON.parse(readFileSync(output + ".json", "utf8"));
if (graph.valid !== true) {
  console.error(graph.diagnostics);
  process.exitCode = 1;
}
