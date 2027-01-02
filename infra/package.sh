#!/bin/sh
# Packages the app for Lambda: the source, the built screens, and only the dependencies it runs with.
set -eu
out=$1
cd "$(dirname "$0")/.."
npm run --silent build
folder=$(mktemp -d)
trap 'rm -rf "$folder"' EXIT
cp -R package.json package-lock.json src db dist "$folder"
(cd "$folder" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent && zip -qry app.zip .)
mv "$folder/app.zip" "$out"
