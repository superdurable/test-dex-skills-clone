import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const graph = execFileSync(
  "dexcli",
  ["visualize", "src/auction-flow.ts", "--json", "--out", "-"],
  { encoding: "utf8" },
);
const definition = JSON.parse(graph);
if (definition.valid !== true) throw new Error(graph);

mkdirSync("dist/flows", { recursive: true });
writeFileSync("dist/flows/auction-flow.json", graph);
console.log("AuctionFlow has a valid Flow Definition Graph.");
