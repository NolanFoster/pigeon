#!/bin/sh
set -e

# Install Rust if not available
if ! command -v cargo > /dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable
  . "$HOME/.cargo/env"
fi

# Add wasm target
rustup target add wasm32-unknown-unknown

# Install worker-build. Pinned because newer worker-build releases require
# wasm-bindgen >= 0.2.121, but worker 0.8 / js-sys 0.3.95 (transitively pinned
# in Cargo.lock) hold wasm-bindgen at 0.2.118.
cargo install worker-build --version 0.8.1 --locked

# Build the worker
worker-build --release

# Apply pending D1 migrations before a production deploy goes live. Workers
# Builds runs this script inside `wrangler deploy` (wrangler.toml [build]), so
# a migration that fails here stops the deploy instead of shipping code that
# expects columns the database does not have (#57 shipped 0004 without it, and
# every publish 500'd for ten weeks).
#
# Production builds only: preview branches (`wrangler versions upload`) and
# local `wrangler dev` must not touch the live database. WORKERS_CI and
# WORKERS_CI_BRANCH are injected by Workers Builds.
if [ "${WORKERS_CI:-}" = "1" ] && [ "${WORKERS_CI_BRANCH:-}" = "main" ]; then
  echo "Applying D1 migrations to pigeon-db (production)"
  if ! npx wrangler d1 migrations apply DB --remote; then
    echo "error: D1 migrations failed. If this is a permission error, add" >&2
    echo "  Account > D1 > Edit to the Workers Builds API token" >&2
    echo "  (dash > My Profile > API Tokens), then retry this build." >&2
    exit 1
  fi
fi
