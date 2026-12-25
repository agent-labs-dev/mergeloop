#!/bin/sh
# Copies the Rust's code again, asks the Rust program every history's every query, and records
# what that was made from, which `stats.test.ts` checks: run it after a change to crates/web/src's
# statistics, crates/store's, crates/core's, or the histories. Scratch (cargo's build) goes to
# $CARGO_TARGET_DIR, by default under /tmp.
set -eu
cd "$(dirname "$0")"
node extract.ts web > src/web.rs
node extract.ts store > store.sql.txt
node histories.ts | CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/stats-fixtures/target}" \
  cargo run --offline --locked -q > expected.jsonl
node inputs.ts > inputs.sha256
