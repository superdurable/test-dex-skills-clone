import { execFileSync } from "node:child_process";

const graphJson = execFileSync("dexcli", [
  "visualize", "src/refill-flow.ts", "--json", "--out", "-", "--open=false", "--lint", "app",
], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const graph = JSON.parse(graphJson);
if (graph.valid !== true) {
  console.error(graph.diagnostics);
  process.exitCode = 1;
} else {
  console.log("PrescriptionRefillFlow has a valid FDG.");
}
