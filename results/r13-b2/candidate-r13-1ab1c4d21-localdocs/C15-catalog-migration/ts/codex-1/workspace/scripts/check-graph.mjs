import { spawnSync } from "node:child_process";

const graph = spawnSync("dexcli", [
  "visualize", "src/migration.ts", "--json", "--out", "-",
], { encoding: "utf8" });
if (graph.error) throw graph.error;
if (graph.stderr) process.stderr.write(graph.stderr);
if (graph.status !== 0) process.exit(graph.status ?? 1);
const document = JSON.parse(graph.stdout);
if (document.valid !== true) {
  process.stderr.write(graph.stdout);
  process.exit(1);
}
