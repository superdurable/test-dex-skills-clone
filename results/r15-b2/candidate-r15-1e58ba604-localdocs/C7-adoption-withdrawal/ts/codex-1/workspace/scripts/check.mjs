import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run(process.execPath, ["node_modules/typescript/bin/tsc"]);
mkdirSync(".local/graphs", { recursive: true });
for (const flow of ["adoption", "home-visit"]) {
  const graph = `.local/graphs/${flow}`;
  run("dexcli", ["visualize", `src/${flow}.ts`, "--json", "--out", graph]);
  const definition = JSON.parse(readFileSync(`${graph}.json`, "utf8"));
  if (definition.valid !== true) throw new Error(`Invalid Flow graph for ${flow}`);
}
