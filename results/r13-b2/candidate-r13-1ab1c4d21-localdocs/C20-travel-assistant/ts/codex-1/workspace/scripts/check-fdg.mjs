import { readFileSync } from "node:fs";

const graph = JSON.parse(readFileSync(0, "utf8"));
if (graph.valid !== true) {
  console.error(JSON.stringify(graph.diagnostics, null, 2));
  process.exitCode = 1;
}
