import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (process.env.DEX_PROCESS_LOG && result.pid) {
    writeFileSync(process.env.DEX_PROCESS_LOG, `${result.pid} ${command} ${args.join(" ")}\n`, { flag: "a" });
  }
  if (result.status !== 0) {
    console.error(result.stderr || result.error);
    try {
      console.error(JSON.parse(result.stdout).diagnostics);
    } catch {
      console.error(result.stdout);
    }
    process.exit(result.status || 1);
  }
  return result.stdout;
}

run(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"]);
mkdirSync(".local/flows", { recursive: true });
for (const name of ["marking-session", "grading-job"]) {
  const graph = run("dexcli", ["visualize", `src/${name}.ts`, "--language", "typescript",
    "--typescript-compiler", "node_modules/typescript", "--lint", "app", "--json", "--out", "-"]);
  if (JSON.parse(graph).valid !== true) throw new Error(`Invalid Flow graph for ${name}`);
  writeFileSync(`.local/flows/${name}.json`, graph);
  console.log(`Validated ${name}`);
}
