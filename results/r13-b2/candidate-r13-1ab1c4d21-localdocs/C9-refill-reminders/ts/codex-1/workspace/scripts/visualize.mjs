import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const directory = ".local/flows";
const output = execFileSync("dexcli", [
  "visualize", "src/prescription-reminders.ts", "--json", "--out", "-",
  "--typescript-compiler", "node_modules/typescript",
], { encoding: "utf8" });
const graph = JSON.parse(output);
if (graph.valid !== true) throw new Error(output);
mkdirSync(directory, { recursive: true });
writeFileSync(`${directory}/PrescriptionReminders.json`, output);
console.log("PrescriptionReminders FDG is valid");
