#!/bin/sh
# Copies the Rust's Stripe client again, has it make every case's call against the program's
# socket, and records what that was made from, which `stripeRust.test.ts` checks: run it after a change
# to crates/billing/src/stripe.rs or to the cases. Scratch (cargo's build) goes to
# $CARGO_TARGET_DIR, by default under /tmp.
set -eu
cd "$(dirname "$0")"
node extract.ts > src/stripe.rs
node cases.ts | CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/stripe-fixtures/target}" \
  cargo run --offline --locked -q > expected.jsonl
node inputs.ts > inputs.sha256
