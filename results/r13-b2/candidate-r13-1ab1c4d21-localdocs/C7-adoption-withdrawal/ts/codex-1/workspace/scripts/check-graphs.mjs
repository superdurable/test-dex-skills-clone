import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";

const outputDirectory = ".local/graphs";
mkdirSync(outputDirectory, { recursive: true });
for (const [file, flowType] of [["adoption", "AdoptionApplication"], ["home-visit", "HomeVisit"]]) {
  const output = `${outputDirectory}/${file}`;
  const result = spawnSync("dexcli", ["visualize", `src/${file}.ts`, "--json", "--out", output], {
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `dexcli visualize failed for ${flowType}`);
  const graph = JSON.parse(readFileSync(`${output}.json`, "utf8"));
  assert.equal(graph.flow.name, flowType);
  assert.equal(graph.valid, true, `Invalid Flow Definition Graph for ${flowType}`);
}
