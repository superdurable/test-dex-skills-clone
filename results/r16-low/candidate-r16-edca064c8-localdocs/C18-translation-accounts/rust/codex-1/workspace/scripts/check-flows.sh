#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
output=.local/flow-definitions
mkdir -p "$output"
dexcli visualize src/submission.rs --flow SubmissionFlow --json --out "$output/SubmissionFlow"
dexcli visualize src/account.rs --flow VendorAccountFlow --json --out "$output/VendorAccountFlow"
dexcli visualize src/translation.rs --flow TranslationFlow --json --out "$output/TranslationFlow"
