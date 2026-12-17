#!/bin/sh
# Regenerates the text fixtures: the inputs from `texts.ts`, then what the Rust's own review
# functions write of them (`crates/mergepatrol/src/review/fixtures.rs`). Run it after a change to
# either. Cargo's build goes to $CARGO_TARGET_DIR, by default the workspace's `target`.
set -eu
cd "$(dirname "$0")"
node texts.ts > texts.inputs.jsonl
(cd ../../../.. && MERGELOOP_WRITE_FIXTURES=1 cargo test -q --offline --locked -p mergepatrol review::fixtures)
