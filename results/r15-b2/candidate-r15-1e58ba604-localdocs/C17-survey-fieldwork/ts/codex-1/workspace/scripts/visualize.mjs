import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const directory = ".local/graphs";
mkdirSync(directory, { recursive: true });
for (const flow of ["study", "fieldwork"]) {
  const out = directory + "/" + flow;
  const analyzer = spawnSync("dexcli", [
    "visualize", "src/" + flow + ".ts", "--json", "--out", out,
    "--typescript-compiler", resolve("node_modules/typescript"),
  ], { stdio: "inherit" });
  if (process.env.PID_LOG && analyzer.pid) {
    appendFileSync(process.env.PID_LOG, `PID ${analyzer.pid} visualize ${flow}\n`);
  }
  if (analyzer.error) throw analyzer.error;
  if (analyzer.status !== 0 || JSON.parse(readFileSync(out + ".json", "utf8")).valid !== true) {
    throw new Error(`Invalid Flow definition for ${flow}`);
  }
}
