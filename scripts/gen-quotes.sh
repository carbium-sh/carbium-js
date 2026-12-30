#!/usr/bin/env bash
# Writes packages/sdk/src/quotes.gen.ts from spec/quotes.proto, the Carbon Quotes contract. Needs pnpm install, no network.
# Usage: scripts/gen-quotes.sh
set -euo pipefail
cd "$(dirname "$0")/.."

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
export PATH="$PWD/packages/sdk/node_modules/.bin:$PATH"
buf generate spec --path spec/quotes.proto -o "$out" --template '{"version":"v2","plugins":[{"local":"protoc-gen-es","out":".","opt":"target=ts"}]}'
cp "$out/quotes_pb.ts" packages/sdk/src/quotes.gen.ts
