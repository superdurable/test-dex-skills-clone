import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";

const result = spawnSync("dexcli", [
  "visualize", "src/digitization.ts", "--json", "--out", "-",
  "--typescript-compiler", "node_modules/typescript",
], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
if (result.stderr) process.stderr.write(result.stderr);
if (result.error) throw result.error;
if (result.status !== 0) {
  if (result.stdout) process.stderr.write(result.stdout);
  process.exit(result.status ?? 1);
}
const graph = JSON.parse(result.stdout);
if (graph.valid !== true) throw new Error("ArchiveDigitization graph is invalid");
mkdirSync(".dex/definitions", { recursive: true });
await writeFile(".dex/definitions/archive-digitization.json", JSON.stringify(graph, null, 2) + "\n");
console.log("Validated .dex/definitions/archive-digitization.json");
