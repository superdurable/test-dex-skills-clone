import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";

const output = "dist/flows";
mkdirSync(output, { recursive: true });
for (const name of ["adoption", "home-visit"]) {
  const prefix = `${output}/${name}`;
  execFileSync("dexcli", [
    "visualize", `src/${name}.ts`, "--json", "--out", prefix,
    "--typescript-compiler", "node_modules/typescript",
  ], { stdio: "inherit" });
  const graph = JSON.parse(readFileSync(prefix + ".json", "utf8"));
  if (graph.valid !== true) throw new Error(`Invalid Dex definition for ${name}`);
}
