#!/bin/sh
# Regenerates the prompt fixtures: the inputs from `inputs.ts`, then what the Rust's own prompt
# functions render of them (`crates/resolver/src/fixtures.rs`). Run it after a change to a prompt
# in crates/resolver, or to `inputs.ts`. Cargo's build goes to $CARGO_TARGET_DIR, by default /tmp.
set -eu
cd "$(dirname "$0")"
node inputs.ts > prompts.inputs.jsonl
(cd ../../../.. && CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/job-prompts/target}" \
  MERGELOOP_WRITE_FIXTURES=1 cargo test -q --offline --locked -p mergepatrol-resolver fixtures)
