import { spawnSync } from "node:child_process";

for (const [source, flow] of [
  ["src/marking-session.ts", "MarkingSession"],
  ["src/grading-job.ts", "GradingJob"],
]) {
  const result = spawnSync("dexcli", [
    "visualize", source, "--language", "typescript", "--flow", flow, "--json", "--out", "-",
  ], { encoding: "utf8" });
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  const graph = result.stdout ? JSON.parse(result.stdout) : undefined;
  if (result.status !== 0 || graph?.valid !== true) {
    if (graph?.diagnostics) console.error(graph.diagnostics);
    process.exit(1);
  }
  console.log(`${flow} graph is valid`);
}
