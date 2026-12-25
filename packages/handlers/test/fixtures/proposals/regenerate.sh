#!/bin/sh
# Copies the Rust's code again, asks the Rust program every case, and records what that was made
# from, which `proposals.test.ts` checks: run it after a change to what crates/web/src writes into
# a repo's PRs, to crates/core's config file, to the skill, or to the cases. Scratch (cargo's
# build) goes to $CARGO_TARGET_DIR, by default under /tmp.
set -eu
cd "$(dirname "$0")"
node extract.ts > src/web.rs
node cases.ts | CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/proposals-fixtures/target}" \
  cargo run --offline --locked -q > expected.jsonl
node inputs.ts > inputs.sha256
