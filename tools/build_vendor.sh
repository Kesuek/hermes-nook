#!/usr/bin/env bash
# Reproducibly rebuilds assets/vendor/three.iife.min.js (Three.js 0.170 + GLTFLoader,
# bundled as a single IIFE exposing globalThis.__THREE = { THREE, GLTFLoader }).
# Pinned inputs: three@0.170.0 (npm), esbuild@0.28.2 (npm). Output is byte-for-byte
# deterministic; the expected sha256 is checked at the end.
set -euo pipefail

THREE_VERSION="0.170.0"
ESBUILD_VERSION="0.28.2"
EXPECTED_SHA256="7541c66b8eee78dde5077c7ba7668a9432cd3b566de12af6f482768849abca62"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"

cat > package.json <<'JSON'
{ "name": "nook-vendor-build", "private": true, "type": "module" }
JSON
npm install --no-audit --no-fund --ignore-scripts "three@${THREE_VERSION}" "esbuild@${ESBUILD_VERSION}" >/dev/null

cat > entry.mjs <<'JS'
export * as THREE from 'three';
export { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
JS

./node_modules/.bin/esbuild entry.mjs \
  --bundle --minify --format=iife --global-name=__THREE --legal-comments=eof \
  --outfile=out.js

GOT="$(sha256sum out.js | awk '{print $1}')"
echo "three@${THREE_VERSION} + esbuild@${ESBUILD_VERSION} -> sha256 ${GOT}"
if [ "${GOT}" != "${EXPECTED_SHA256}" ]; then
  echo "ERROR: hash mismatch — expected ${EXPECTED_SHA256}" >&2
  exit 1
fi
cp out.js "${ROOT}/assets/vendor/three.iife.min.js"
echo "OK: wrote ${ROOT}/assets/vendor/three.iife.min.js"
