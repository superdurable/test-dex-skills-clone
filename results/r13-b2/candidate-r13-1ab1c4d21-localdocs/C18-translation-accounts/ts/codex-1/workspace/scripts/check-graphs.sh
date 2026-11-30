#!/bin/sh
set -eu
mkdir -p dist/graphs
dexcli visualize src/account.ts --json --out dist/graphs/VendorAccountFlow
dexcli visualize src/translation.ts --json --out dist/graphs/TranslationJobFlow
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  for (const flow of ["VendorAccountFlow", "TranslationJobFlow"]) {
    const graph = JSON.parse(readFileSync("dist/graphs/" + flow + ".json", "utf8"));
    if (graph.valid !== true || graph.flow?.name !== flow) {
      throw new Error("Invalid flow definition for " + flow);
    }
  }
'
