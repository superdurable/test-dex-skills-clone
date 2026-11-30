#!/bin/sh
set -eu
mkdir -p fdg
for flow in submission-flow account-flow job-flow; do
  dexcli visualize "src/$flow.ts" --json --out "fdg/$flow"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const file = process.argv[1];
    if (JSON.parse(readFileSync(file, "utf8")).valid !== true) {
      throw new Error("Invalid flow definition: " + file);
    }
  ' "fdg/$flow.json"
done
