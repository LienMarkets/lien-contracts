#!/usr/bin/env bash
# Builds the short-lived test copy of the program: the same code under a second address.
# The production build (target/deploy/lien.so) and the IDL are not touched.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
BEFORE="$(sha256sum target/deploy/lien.so | awk '{print $1}')"
cargo build-sbf --manifest-path programs/lien/Cargo.toml --features testcopy --sbf-out-dir target/deploy-test
cp target/deploy-test/lien.so target/deploy/lien_test.so
AFTER="$(sha256sum target/deploy/lien.so | awk '{print $1}')"
[ "$BEFORE" = "$AFTER" ] || { echo "The production build changed. Stop and look." >&2; exit 1; }
echo "Test copy: target/deploy/lien_test.so  sha256 $(sha256sum target/deploy/lien_test.so | awk '{print $1}')"
echo "Production build unchanged: sha256 $AFTER"
